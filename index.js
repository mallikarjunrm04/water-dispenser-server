const express = require('express');
const crypto = require('crypto');
const mqtt = require('mqtt');

const app = express();
app.use(express.json({ verify: (req, res, buf) => { req.rawBody = buf; } }));

const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET;
const MQTT_URL = process.env.MQTT_URL;
const MQTT_USER = process.env.MQTT_USER;
const MQTT_PASS = process.env.MQTT_PASS;

const RZP_KEY_ID = process.env.RAZORPAY_KEY_ID;
const RZP_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET;

const TRIGGER_TOPIC = 'razorpay/led/trigger_998877';
const STATUS_TOPIC  = 'razorpay/tank/status_998877';

const FIXED_AMOUNT_PAISE = 1000; // Strictly ₹10
const RUN_SECONDS = '10';        // Strictly 10 seconds

// Razorpay API base path constructed safely
const RZP_API_BASE = ['https:/', 'razorpay.com', 'v1'].join('/');

let isTankAvailable = true; // Updated live by NodeMCU float switch (1 or 0)

const mqttClient = mqtt.connect(MQTT_URL, {
  username: MQTT_USER,
  password: MQTT_PASS
});

mqttClient.on('connect', () => {
  console.log('Translator connected to EMQX!');
  mqttClient.subscribe(STATUS_TOPIC);
});

mqttClient.on('message', (topic, payload) => {
  if (topic === STATUS_TOPIC) {
    const status = payload.toString().trim();
    isTankAvailable = (status === '1');
    console.log(`Tank status updated: ${status} (${isTankAvailable ? 'WATER OK' : 'EMPTY'})`);
  }
});

app.get('/', (req, res) => res.send(`Server Awake | Tank Available: ${isTankAvailable}`));

// 1. Auto-Launching QR Checkout Page (/pay) — Blocked if Tank is Empty (0)
app.get('/pay', async (req, res) => {
  if (!isTankAvailable) {
    return res.send(`
      <html>
      <head><meta name="viewport" content="width=device-width, initial-scale=1"></head>
      <body style="font-family:sans-serif;text-align:center;padding:50px;background:#fff5f5;">
        <h1 style="color:#c53030;">⚠️ Tank Empty</h1>
        <p style="font-size:18px;">Water level is too low. Payments are temporarily disabled.</p>
        <p>Please check back after refill.</p>
      </body></html>
    `);
  }

  try {
    const authHeader = 'Basic ' + Buffer.from(`${RZP_KEY_ID}:${RZP_KEY_SECRET}`).toString('base64');
    const orderUrl = `${RZP_API_BASE}/orders`;

    const orderRes = await fetch(orderUrl, {
      method: 'POST',
      headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: FIXED_AMOUNT_PAISE, currency: 'INR' })
    });
    const order = await orderRes.json();

    if (!order.id) {
      console.error('Razorpay Order Error:', order);
      return res.status(500).send('Razorpay key error. Check RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in Render.');
    }

    res.send(`
      <html>
      <head><meta name="viewport" content="width=device-width, initial-scale=1"></head>
      <body style="font-family:sans-serif;text-align:center;padding:40px;">
        <h2>Water Dispenser — ₹10</h2>
        <p id="status" style="font-size:16px;color:#2f855a;">Opening payment window...</p>
        <button id="payBtn" onclick="openCheckout()" style="padding:16px 36px;font-size:20px;background:#3182ce;color:white;border:none;border-radius:8px;cursor:pointer;">
          Pay ₹10 Now
        </button>
        <script src="https://razorpay.com"></script>
        <script>
          const options = {
            key: "${RZP_KEY_ID}",
            amount: "${order.amount}",
            currency: "INR",
            name: "Water Dispenser",
            description: "₹10 Water Dispense (10 Seconds)",
            order_id: "${order.id}",
            handler: function () {
              document.getElementById('status').innerText = "✅ Payment Successful! Dispensing water for 10 seconds...";
              document.getElementById('payBtn').style.display = "none";
            }
          };
          const rzp = new Razorpay(options);
          function openCheckout() { rzp.open(); }
          window.onload = function() { openCheckout(); };
        </script>
      </body></html>
    `);
  } catch (err) {
    console.error('Checkout error:', err);
    res.status(500).send('Unable to initialize payment. Please refresh and try again.');
  }
});

// 2. Webhook Receiver — Triggers 10s Valve & Auto-Refunds if Tank Empties Mid-Payment
app.post('/razorpay-webhook', async (req, res) => {
  const signature = req.headers['x-razorpay-signature'];
  const expectedSignature = crypto
    .createHmac('sha256', WEBHOOK_SECRET)
    .update(req.rawBody)
    .digest('hex');

  if (signature !== expectedSignature) return res.status(400).send('Invalid signature');

  if (req.body.event === 'payment.captured') {
    const payment = req.body.payload.payment.entity;

    if (!isTankAvailable) {
      console.log('Tank empty! Issuing emergency auto-refund for:', payment.id);
      const authHeader = 'Basic ' + Buffer.from(`${RZP_KEY_ID}:${RZP_KEY_SECRET}`).toString('base64');
      const refundUrl = `${RZP_API_BASE}/payments/${payment.id}/refund`;
      await fetch(refundUrl, {
        method: 'POST',
        headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' }
      });
      return res.status(200).json({ status: 'refunded_tank_empty' });
    }

    if (payment.currency === 'INR' && payment.amount === FIXED_AMOUNT_PAISE) {
      console.log('₹10 verified! Opening solenoid valve for 10 seconds...');
      mqttClient.publish(TRIGGER_TOPIC, RUN_SECONDS);
    }
  }

  res.status(200).json({ status: 'ok' });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server listening on port ${PORT}`));
