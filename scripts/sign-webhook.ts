import { createHmac } from 'crypto';

const secret = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const orderId = process.argv[2];
const amount = Number(process.argv[3] || '500');

if (!orderId) {
  console.error('Usage: npx tsx scripts/sign-webhook.ts <order_id> [amount]');
  process.exit(1);
}

const payload = {
  id: `evt_${Date.now()}`,
  type: 'payment.succeeded',
  data: { order_id: orderId, amount },
};

const rawBody = JSON.stringify(payload);
const t = Math.floor(Date.now() / 1000);
const v1 = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');

console.log('X-Signature:', `t=${t},v1=${v1}`);
console.log('Body:', rawBody);
