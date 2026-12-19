# s3/ fixture sources (AWS S3 + MinIO)

[Fixture licenses and notices](../NOTICE.md)

Upstream examples were fetched on 2026-10-08. Every JSON file was parsed and re-serialized with 2-space indentation, so whitespace differs from the source. Values and key order are unchanged unless an edit is listed below.

## AWS S3, classic notification format (`Records[]`)

| Fixture | Source | Edits |
| --- | --- | --- |
| `lambda-put.json` | "Example message when an object is created using a PUT request", https://docs.aws.amazon.com/AmazonS3/latest/userguide/notification-content-structure.html | None. `eventVersion` is `"2.6"`. |
| `lambda-put-encoded-key.json` | Lambda tutorial test event, https://docs.aws.amazon.com/lambda/latest/dg/with-s3-example.html. This is the only official doc example with an encoded key: `"key": "test%2Fkey"`. | None. `eventVersion` is `"2.0"`. |
| `lambda-put-encoded-key-plus.json` | Copy of `lambda-put.json`. | **Edited.** `Records[0].s3.object.key` changed from `HappyFace.jpg` to `photos/my+summer%282024%29.jpg`, which should decode to `photos/my summer(2024).jpg`. No doc example shows `+` for a space, but the encoding rule is documented (see below). |
| `lambda-delete.json` | AWS Powertools for Lambda (Python) test fixture, https://github.com/aws-powertools/powertools-lambda-python/blob/develop/tests/events/s3EventDeleteObject.json | None. The S3 docs have no `ObjectRemoved:*` example in `Records[]` form. This fixture omits `size`, `eTag` and `versionId`. The official SAM CLI template agrees: https://github.com/aws/aws-sam-cli/blob/develop/samcli/lib/generated_sample_events/events/s3/S3Delete.json has only `key` and `sequencer` in `object`. |
| `sqs-body.json` | AWS Powertools test fixture, https://github.com/aws-powertools/powertools-lambda-python/blob/develop/tests/events/s3SqsEvent.json. It is a real-looking S3 → SQS → Lambda event; `body` is the JSON-stringified S3 event. | None. The envelope shape matches the Lambda SQS docs, https://docs.aws.amazon.com/lambda/latest/dg/with-sqs.html. |
| `sns-in-sqs.json` | **Assembled** from three docs: (1) the SQS envelope is `Records[0]` of the Lambda SQS "Example standard queue message event", https://docs.aws.amazon.com/lambda/latest/dg/with-sqs.html; (2) `body` is the SNS notification as delivered to a subscribed SQS queue (raw message delivery off), https://docs.aws.amazon.com/sns/latest/dg/sns-sqs-as-subscriber.html, with the doc's `" : "` formatting and newlines kept; (3) `Message` is `lambda-put.json`, compact-stringified. | **Edited.** SNS `"Message" : "Hello world!"` was replaced with the stringified S3 event. The SQS `messageAttributes` (the doc's `myAttribute` example) was emptied. `md5OfBody` is the doc's original value and no longer matches the body. The SNS `Subject` keeps the doc text (`"Testing publish to subscribed queues"`), so parsers must not rely on `Subject`. |
| `test-event.json` | "Amazon S3 test message", https://docs.aws.amazon.com/AmazonS3/latest/userguide/notification-content-structure.html | None. |

## AWS S3 → EventBridge

| Fixture | Source | Edits |
| --- | --- | --- |
| `eventbridge-created.json` | "Object created", https://docs.aws.amazon.com/AmazonS3/latest/userguide/ev-events.html | None |
| `eventbridge-deleted.json` | "Object deleted (using DeleteObject)", same page | None. `deletion-type` is `"Delete Marker Created"`. |
| `eventbridge-deleted-lifecycle.json` | "Object deleted (using lifecycle expiration)", same page | None. `reason` is `"Lifecycle Expiration"` and `source-ip-address` is absent. |

EventBridge key encoding: **not URL-encoded.** The S3 docs say nothing about it either way; every example uses `example-key`. The evidence is aws-samples PR #43 (official AWS samples org, merged 2026-10-02): https://github.com/aws-samples/s3-to-lambda-patterns/pull/43. Its description says "Verified on AWS that keys in these events are **not** URL-encoded (unlike S3 → Lambda notifications)". Commit 6071ada adds "S3 EventBridge events carry object keys as-is … Verified with a 'plus+test (2).jpg' key." This matches the plan's belief. It comes from a verified sample-repo change, not from the S3 user guide.

The S3 event type to EventBridge `detail-type` mapping is at https://docs.aws.amazon.com/AmazonS3/latest/userguide/ev-mapping-troubleshooting.html:

- `Object Created` covers `ObjectCreated:Put|Post|Copy|CompleteMultipartUpload`.
- `Object Deleted` covers `ObjectRemoved:Delete|DeleteMarkerCreated` and `LifecycleExpiration:Delete|DeleteMarkerCreated`.

## Not sourced

- `lambda-delete-marker.json` (`ObjectRemoved:DeleteMarkerCreated` in `Records[]` form) was **not created**. No AWS doc, SAM template or Powertools fixture shows one. The event name is documented at https://docs.aws.amazon.com/AmazonS3/latest/userguide/notification-how-to-event-types-and-destinations.html. Tests can derive one from `lambda-delete.json` by changing `eventName`.

## Key encoding

[Amazon S3 event records](https://docs.aws.amazon.com/AmazonS3/latest/userguide/notification-content-structure.html) use form encoding for object keys, so a plus sign represents a space. The Lambda examples handle this with a plus-to-space substitution before URI decoding in Node and `urllib.parse.unquote_plus` in Python. AWS omits the `s3:` prefix from `eventName`.

## MinIO

The webhook fixtures use synthetic data. See the [AIStor notification schema](https://docs.min.io/aistor/administration/bucket-notifications/) and [community examples](https://github.com/minio/minio/blob/master/docs/bucket/notifications/README.md).

| Fixture | Behavior tested |
| --- | --- |
| `minio-webhook-put.json` | A JPEG upload with the top-level `EventName` and `Key`, an `s3:` prefix on the record event name, content type and user metadata. |
| `minio-webhook-put.headers.json` | The two [webhook headers](https://github.com/minio/minio/blob/master/internal/event/target/webhook.go) with a placeholder token. |
| `minio-webhook-put-encoded-key.json` | The top-level key includes the bucket and raw path. The record uses Go query escaping, including `%2F` for a slash and `+` for a space. See [event construction](https://github.com/minio/minio/blob/master/cmd/event-notification.go) and [issue 7665](https://github.com/minio/minio/issues/7665). |
| `minio-webhook-delete.json` | An unversioned delete omits size, ETag, content type and metadata. |

The [AIStor settings](https://docs.min.io/aistor/reference/aistor-server/settings/notifications/webhook-service/) describe passing the configured authorization value through unchanged. The [community webhook sender](https://github.com/minio/minio/blob/master/internal/event/target/webhook.go) adds `Bearer` to a bare token and preserves an explicit two-part scheme and token. It sends a JSON POST.

The MinIO event type list (AIStor docs page above) also includes `s3:ObjectCreated:PutTagging|DeleteTagging|PutRetention|PutLegalHold|PutEncryption`, `s3:ObjectRemoved:DeleteAllVersions|NoOP` and `s3:LifecycleDelMarkerExpiration:Delete`. See NOTES.md for how to map them.
