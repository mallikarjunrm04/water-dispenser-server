const express = require('express');
const crypto = require('crypto');
const mqtt = require('mqtt');

const app = express();

app.use(express.json({
  verify: (req, res, buf) => {
    req.rawBody = buf;
  }
}));

const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET;
const MQTT_URL = process.env.MQTT_URL;
const MQTT_USER = process.env.MQTT_USER;
const MQTT_PASS = process.env.MQTT_PASS;
const MQTT_TOPIC = 'razorpay/led/trigger_998877';

const mqttClient = mqtt.connect(MQTT_URL, {
  username: MQTT_USER,
  password: MQTT_PASS
});

mqttClient.on('connect', () => {
  console.log('Translator connected to EMQX!');
});

app.get('/', (req, res) => res.send('Water Dispenser Server is Awake!'));

app.post('/razorpay-webhook', (req, res) => {
  const signature = req.headers['x-razorpay-signature'];
  const expectedSignature = crypto
    .createHmac('sha256', WEBHOOK_SECRET)
    .update(req.rawBody)
    .digest('hex');

  if (signature !== expectedSignature) {
    return res.status(400).send('Invalid signature');
  }

  // Razorpay counts money in Paise (10 Rupees = 1000 Paise)
  if (req.body.event === 'payment.captured') {
    const payment = req.body.payload.payment.entity;
    if (payment.amount === 1000 && payment.currency === 'INR') {
      console.log('10 Rupees verified! Sending ON signal...');
      mqttClient.publish(MQTT_TOPIC, 'ON');
    }
  }

  res.status(200).json({ status: 'ok' });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server listening on port ${PORT}`));
