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

// Razorpay URLs constructed safely with full paths
const RZP_API_BASE = 'https://' + 'api.' + 'razorpay.com' + '/v1';
const RZP_CHECKOUT_JS = 'https://' + 'checkout.' + 'razorpay.com' + '/v1/checkout.js';

let isTankAvailable = false;          // Default locked until NodeMCU sends "1"
let lastHeartbeatAt = 0;              // Timestamp of last live "1" heartbeat
const processedPayments = new Set();  // Prevents duplicate webhook triggers

// Machine is ready ONLY if tank has water ("1") AND NodeMCU sent a heartbeat within 25 seconds
function isMachineReady() {
  const isOnline = (Date.now() - lastHeartbeatAt) < 25000;
  return isTankAvailable && isOnline;
}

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
    if (isTankAvailable) {
      lastHeartbeatAt = Date.now();
    } else {
      lastHeartbeatAt = 0; // Immediately mark unavailable when "0" or LWT arrives
    }
    console.log(`Status update: ${status} | Machine Ready: ${isMachineReady()}`);
  }
});

app.get('/', (req, res) => {
  res.send(`Server Awake | Machine Ready: ${isMachineReady()} | Tank Water: ${isTankAvailable}`);
});

// Live status check endpoint for the /pay webpage
app.get('/tank-status', (req, res) => {
  res.json({ available: isMachineReady() });
});

// 1. Permanent QR Code Landing Page (/pay) — Disabled when NodeMCU is OFF or Tank is Empty
app.get('/pay', async (req, res) => {
  if (!isMachineReady()) {
    return res.send(`
      <html>
      <head>
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <meta http-equiv="refresh" content="5">
      </head>
      <body style="font-family:sans-serif;text-align:center;padding:50px;background:#fff5f5;">
        <h1 style="color:#c53030;">⚠️ Dispenser Unavailable</h1>
        <p style="font-size:18px;">Either the tank is empty or the machine is offline.</p>
        <p style="color:#666;">Payments are temporarily disabled. This page will unlock automatically once ready.</p>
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
      return res.status(500).send('Razorpay error: ' + JSON.stringify(order));
    }

    res.send(`
      <html>
      <head><meta name="viewport" content="width=device-width, initial-scale=1"></head>
      <body style="font-family:sans-serif;text-align:center;padding:40px;">
        <h2>Water Dispenser — ₹10</h2>
        <p id="status" style="font-size:16px;color:#2f855a;">● Machine Ready — Opening payment window...</p>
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

          // Auto-lock page immediately if tank empties or NodeMCU turns off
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

// 2. Webhook Receiver — Prevents duplicate triggers & auto-refunds if unavailable mid-payment
app.post('/razorpay-webhook', async (req, res) => {
  const signature = req.headers['x-razorpay-signature'];
  const expectedSignature = crypto
    .createHmac('sha256', WEBHOOK_SECRET)
    .update(req.rawBody)
    .digest('hex');

  if (signature !== expectedSignature) return res.status(400).send('Invalid signature');

  if (req.body.event === 'payment.captured') {
    const payment = req.body.payload.payment.entity;

    // Ignore duplicate webhook retries for the exact same payment ID
    if (processedPayments.has(payment.id)) {
      console.log('Duplicate webhook retry ignored for payment:', payment.id);
      return res.status(200).json({ status: 'already_processed' });
    }
    processedPayments.add(payment.id);

    if (!isMachineReady()) {
      console.log('Machine offline or tank empty! Issuing auto-refund for:', payment.id);
      const authHeader = 'Basic ' + Buffer.from(`${RZP_KEY_ID}:${RZP_KEY_SECRET}`).toString('base64');
      await fetch(`${RZP_API_BASE}/payments/${payment.id}/refund`, {
        method: 'POST',
        headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' }
      });
      return res.status(200).json({ status: 'refunded_unavailable' });
    }

    if (payment.currency === 'INR' && payment.amount === FIXED_AMOUNT_PAISE) {
      console.log('₹10 verified! Opening solenoid valve & LED for 10 seconds...');
      mqttClient.publish(TRIGGER_TOPIC, RUN_SECONDS);
    }
  }

  res.status(200).json({ status: 'ok' });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server listening on port ${PORT}`));
