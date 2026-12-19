# s3-compatible/ fixture sources

[Fixture licenses and notices](../NOTICE.md)

Sources checked 2026-10-08 in an audit of every S3-compatible adapter's notification support. Only RustFS, Wasabi and Storj document S3 `Records[]`-shaped notifications with an example. The other wrappers have none, or use their own format (Oracle, IBM COS, Alibaba, Tencent, Yandex), or don't document the payload (IDrive e2).

| Fixture | Source | Edits |
| --- | --- | --- |
| `rustfs-webhook.json` | Synthetic event using the [RustFS notification format](https://docs.rustfs.com/en/operations/event-notifications). | Minimal record with an encoded slash and no source, timestamp, ETag, version or sequencer. |
| `wasabi-sns-message.json` | Synthetic event using the [Wasabi notification format](https://docs.wasabi.com/docs/event-notifications-bucket). | Tests the `wasabi:s3` source both directly and inside the `Message` of an SNS notification. |
| `storj-event.json` | The example event on https://storj.dev/dcs/buckets/bucket-eventing (fetched 2026-10-08; the page's Markdown source is `app/(docs)/dcs/buckets/bucket-eventing/page.md` in github.com/storj/docs). | None. |
| `storj-test-event.json` | The test event on the same page. | None. |

Storj delivers only to a Google Pub/Sub topic. The S3 event is the message's `data`, base64-encoded, with no message attributes: the publisher sends `&pubsub.Message{Data: data}` (`satellite/eventing/pubsub.go` in github.com/storj/storj). Keys are encoded per path segment with Go's `url.QueryEscape`, keeping `/`: `my file+test (1).txt` becomes `my+file%2Btest+%281%29.txt` (`EncodeForS3Event` and its test vectors in `satellite/eventing/notification.go` / `notification_test.go`). That is the same rule as AWS, so the `s3` decoder applies. The Pub/Sub envelopes in the tests are built around `storj-event.json`, in the push and pull shapes from `../gcs/`.
