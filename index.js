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

// Razorpay URLs constructed safely so paths never get clipped
const RZP_API_BASE = 'https://' + 'api.' + 'razorpay.com' + '/v1';
const RZP_CHECKOUT_JS = 'https://' + 'checkout.' + 'razorpay.com' + '/v1/checkout.js';



let isTankAvailable = false;          // Default to locked (false) until NodeMCU reports 1
const processedPayments = new Set();  // Blocks duplicate Razorpay webhook retries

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

// Live status check endpoint for the /pay webpage
app.get('/tank-status', (req, res) => {
  res.json({ available: isTankAvailable });
});

// 1. Permanent QR Code Landing Page (/pay) — Disabled when Tank is Empty (0)
app.get('/pay', async (req, res) => {
  if (!isTankAvailable) {
    return res.send(`
      <html>
      <head>
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <meta http-equiv="refresh" content="5">
      </head>
      <body style="font-family:sans-serif;text-align:center;padding:50px;background:#fff5f5;">
        <h1 style="color:#c53030;">⚠️ Tank Empty</h1>
        <p style="font-size:18px;">Water level is too low. Payments are disabled.</p>
        <p style="color:#666;">This page will unlock automatically once refilled.</p>
      </body></html>
    `);
  }

  try {
    const authHeader = 'Basic ' + Buffer.from(`${RZP_KEY_ID}:${RZP_KEY_SECRET}`).toString('base64');
    const orderRes = await fetch(`${RZP_API_BASE}/orders`, {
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
        <p id="status" style="font-size:16px;color:#2f855a;">● Tank Ready — Opening payment window...</p>
        <button id="payBtn" onclick="openCheckout()" style="padding:16px 36px;font-size:20px;background:#3182ce;color:white;border:none;border-radius:8px;cursor:pointer;">
          Pay ₹10 Now
        </button>
        <script src="${RZP_CHECKOUT_JS}"></script>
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

          // Lock page immediately if tank empties while customer is on screen
          setInterval(async () => {
            const res = await fetch('/tank-status');
            const data = await res.json();
            if (!data.available) location.reload();
          }, 2000);
        </script>
      </body></html>
    `);
  } catch (err) {
    console.error('Checkout error:', err);
    res.status(500).send('Unable to initialize payment. Please refresh.');
  }
});

// 2. Webhook Receiver — Prevents duplicate triggers & auto-refunds if tank emptied mid-payment
app.post('/razorpay-webhook', async (req, res) => {
  const signature = req.headers['x-razorpay-signature'];
  const expectedSignature = crypto
    .createHmac('sha256', WEBHOOK_SECRET)
    .update(req.rawBody)
    .digest('hex');

  if (signature !== expectedSignature) return res.status(400).send('Invalid signature');

  if (req.body.event === 'payment.captured') {
    const payment = req.body.payload.payment.entity;

    // Prevent the same payment ID from ever triggering the dispenser twice
    if (processedPayments.has(payment.id)) {
      console.log('Duplicate webhook retry ignored for payment:', payment.id);
      return res.status(200).json({ status: 'already_processed' });
    }
    processedPayments.add(payment.id);

    if (!isTankAvailable) {
      console.log('Tank empty! Issuing emergency auto-refund for:', payment.id);
      const authHeader = 'Basic ' + Buffer.from(`${RZP_KEY_ID}:${RZP_KEY_SECRET}`).toString('base64');
      await fetch(`${RZP_API_BASE}/payments/${payment.id}/refund`, {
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
