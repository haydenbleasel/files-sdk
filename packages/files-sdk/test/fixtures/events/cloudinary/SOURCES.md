# cloudinary/ fixture sources (Cloudinary webhook notifications)

[Fixture licenses and notices](../NOTICE.md)

The upload, delete and rename examples use synthetic data based on the [notification schema](https://cloudinary.com/documentation/notifications). The signature vectors below were checked on 2026-10-08. The `.body` file preserves the original bytes.

| Fixture | Source | Edits |
| --- | --- | --- |
| `upload.json`, `upload.headers.json` | Synthetic upload with request, asset and version identifiers. | The timestamp matches the test clock. The header file has a placeholder. Tests sign the body at runtime. |
| `upload-simple.json` | Synthetic upload. | Omits the request and version identifiers. |
| `delete.json` | Synthetic deletion. | The only timestamp is `notification_context.triggered_at`. The resources array carries one asset. |
| `rename.json` | Synthetic rename. | Includes old and new public IDs and a trigger time with microseconds. |
| `sdk-sha256-vector.body` | `JSON.stringify(expected_parameters)` in the `verifyNotificationSignature` tests of cloudinary/cloudinary_npm (MIT), https://github.com/cloudinary/cloudinary_npm/blob/master/test/utils/utils_spec.js | None. The bytes are `{"public_id":"b8sjhoslj8cq8ovoa0ma","version":"1555337587","width":1000,"height":800}`. |
| `sdk-sha256-vector.headers.json` | Same test: `api_secret: 'hardcoded'`, `signature_algorithm: 'sha256'`, timestamp `7952342400000`, signature `6c5a29fd8815772fbac2f10ae741e093d0859313947ef8fadeb29126ded6649c`. | Header names come from the doc. The SDK test passes the timestamp in milliseconds (`7952342400000` is year 2222). A real `X-Cld-Timestamp` is in seconds. |
| `signing.json` | Both vectors: the doc's worked SHA-1 example (body `{public_id: 'sample'}`, timestamp `1315060510`, secret `abcd` gives `25f7e91709c858b97d688ce8da799dedb290d9ef`), https://cloudinary.com/documentation/notification_signatures, and the SDK SHA-256 vector. | None. Both were re-verified locally on 2026-10-08. The doc body is not valid JSON, so it only exists as a string in `signing.json`. |

## Signature

[Cloudinary verification](https://cloudinary.com/documentation/notification_signatures) uses SHA-1 or SHA-256 in hex. Select the dedicated webhook secret if configured, otherwise the secret for the oldest active key. Check the age of the delivery as well as its signature.

This is a **plain hash of body + timestamp + secret, not an HMAC**. The Node SDK does the same: `compute_hash(data + timestamp + api_secret, signature_algorithm, 'hex')`, with a default `valid_for = 7200` seconds (`lib/utils/index.js`).

## New signing scheme (EdDSA v2), not yet verifiable

https://cloudinary.com/documentation/notifications ("Per-trigger webhook signing (auth_scheme)") now documents a per-trigger `auth_scheme`:

| auth_scheme | Headers |
| --- | --- |
| `default` | `X-Cld-Timestamp`, `X-Cld-Signature`, `X-Cld-Signature_v2` ("Sends both the legacy HMAC-SHA1 signature and EdDSA v2 signing") |
| `legacy_hmac` | `X-Cld-Timestamp`, `X-Cld-Signature` |
| `eddsa_v2` | `X-Cld-Timestamp`, `X-Cld-Signature_v2` ("Ed25519 / EdDSA v2 signing using a Cloudinary-managed key pair (legacy HMAC not sent)") |

The table calls the legacy scheme "HMAC-SHA1", but the verification page describes a plain SHA digest. The SDKs implement the plain digest. No doc found publishes the EdDSA public key, its encoding, or what bytes it signs. A trigger can also set a Mustache `payload_template` that replaces the body entirely. **Live capture needed** for `X-Cld-Signature_v2`.
