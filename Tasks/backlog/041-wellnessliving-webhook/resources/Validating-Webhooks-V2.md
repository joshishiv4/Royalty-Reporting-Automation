# Validating Webhooks (V2)

Every webhook WellnessLiving sends is signed so you can confirm it came from us and was not altered in transit. This guide explains how to verify the signature on a V2 subscription.

## What you need

- Your `webhook_key`, provided when your subscription was created. Keep it private and never expose it in client-side code.
- The **raw request body**, exactly as received.
- The `X-Signature-256` request header.

## How the signature works

For V2 subscriptions, the signature is:

```
base64( HMAC-SHA256( key = webhook_key, message = raw request body ) )
```

- The message is the **entire** JSON body we send, including the `meta_data` block.
- The result is **base64 encoded** (not hex).
- It is sent in the `X-Signature-256` header:

```
X-Signature-256: 3q2+7wQ1x0b0l1pC8mZr5n0o9d2f3Yk1Gv6s7tJ4h8U=
```

> **V1 vs V2:** V1 subscriptions signed only the payload *without* `meta_data`. V2 signs the full body that is actually sent. If you are migrating from V1, you must now sign over the whole request body. You can confirm your version from `meta_data.version` in any webhook.

## Steps to verify

1. Read the raw request body as a string, **before** any JSON parsing.
2. Compute an HMAC-SHA256 of that string using your `webhook_key`, and base64 encode the result.
3. Compare it to the `X-Signature-256` header using a **constant-time** comparison.
4. If they do not match, reject the request (respond `401`/`403`) and do not process it.

## Important: use the raw body

The signature is calculated over the exact bytes we send. If you parse the JSON and re-serialize it, key order, spacing, slash escaping (`\/` vs `/`) and unicode escaping can differ and the signature will no longer match.

Common pitfalls:

- Using `$request->all()`, `req.body` (already parsed), or `request.json` instead of the raw body.
- Body-parsing middleware consuming the stream before you can read it.
- Comparing with `==` instead of a constant-time function (vulnerable to timing attacks).
- Treating the signature as hex instead of base64.

## Examples

### PHP

```php
$rawBody   = file_get_contents('php://input');
$received  = $_SERVER['HTTP_X_SIGNATURE_256'] ?? '';
$expected  = base64_encode(hash_hmac('sha256', $rawBody, $webhookKey, true));

if (! hash_equals($expected, $received)) {
    http_response_code(401);
    exit('Invalid signature');
}

$payload = json_decode($rawBody, true);
```

### Laravel

```php
public function handle(Request $request)
{
    $rawBody  = $request->getContent();
    $expected = base64_encode(hash_hmac('sha256', $rawBody, config('services.wl.webhook_key'), true));

    abort_unless(hash_equals($expected, (string) $request->header('X-Signature-256')), 401);

    $payload = $request->json()->all();
}
```

### Node.js (Express)

```js
const crypto = require('crypto');
const express = require('express');
const app = express();

// Capture the raw body, don't use the parsed one for verification
app.use(express.json({
  verify: (req, _res, buf) => { req.rawBody = buf; },
}));

app.post('/webhooks', (req, res) => {
  const received = req.get('X-Signature-256') || '';
  const expected = crypto
    .createHmac('sha256', process.env.WEBHOOK_KEY)
    .update(req.rawBody)
    .digest('base64');

  const a = Buffer.from(received);
  const b = Buffer.from(expected);

  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.sendStatus(401);
  }

  res.sendStatus(200);
});
```

### Python (Flask)

```python
import base64, hashlib, hmac, os
from flask import Flask, request, abort

app = Flask(__name__)

@app.post("/webhooks")
def webhook():
    raw_body = request.get_data()  # raw bytes
    received = request.headers.get("X-Signature-256", "")
    digest = hmac.new(os.environ["WEBHOOK_KEY"].encode(), raw_body, hashlib.sha256).digest()
    expected = base64.b64encode(digest).decode()

    if not hmac.compare_digest(expected, received):
        abort(401)

    payload = request.get_json()
    return "", 200
```

## Other headers

Each request also includes these headers, which are useful for routing and debugging:

| Header | Description |
| --- | --- |
| `X-Signature-256` | Base64 HMAC-SHA256 signature of the raw body |
| `X-Topic` | Topic and event, e.g. `client.create` |
| `X-Business_Id` | The WellnessLiving business ID |
| `X-Generated_At` | When the event was generated (ISO 8601) |
| `X-Sent_At` | When this delivery attempt was sent (ISO 8601) |
| `User-Agent` | `Wellnessliving.Webhook` |

> `X-Sent_At` changes on every retry and is **not** part of the signed body, so it will not affect verification.

## Responding

Return any `2xx` status once you have verified and accepted the webhook. A `429` triggers a retry after a short delay, and other non-`2xx` responses are retried with a backoff for up to 3 days. Requests time out after 5 seconds, so acknowledge quickly and process asynchronously.

## Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| Signature never matches | Verifying against re-serialized JSON instead of the raw body |
| Signature never matches | Comparing against a hex digest instead of base64 |
| Worked on V1, fails on V2 | You are still signing only the payload without `meta_data` |
| Intermittent failures | A proxy or middleware is modifying the body (compression, whitespace, charset) |
| Everything fails | Wrong `webhook_key`, or trailing whitespace/newline in the stored key |
