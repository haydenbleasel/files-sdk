# Event fixture notices

Each linked `SOURCES.md` identifies original examples and records how Files SDK selected, reformatted, combined or changed them. Keep these records and the applicable licenses with redistributed samples. Notices live beside the payloads because inserting a comment into a signed body changes its bytes.

## Apache License 2.0

The [Apache License 2.0](../../../../../licenses/Apache-2.0.txt) applies to material from the following projects.

- [Box](box/SOURCES.md) uses examples from [Box developer documentation](https://github.com/box/developer.box.com) and test vectors from the [Box Node SDK](https://github.com/box/box-node-sdk). Files SDK derived deletion and trash examples from the upload example. © 2020 Box, Inc.
- [Google Cloud Storage](gcs/SOURCES.md) uses data from [Google CloudEvents](https://github.com/googleapis/google-cloudevents) and [Functions Framework conformance tests](https://github.com/GoogleCloudPlatform/functions-framework-conformance), including conversions between delivery formats. The [CloudEvents specification](https://github.com/cloudevents/spec) is copyright 2018 CloudEvents Authors.
- [SNS HTTP](sns-http/SOURCES.md) includes test messages and certificates from the [AWS SDK for Java](https://github.com/aws/aws-sdk-java-v2), [AWS SDK for Ruby](https://github.com/aws/aws-sdk-ruby) and [SNS message validator for PHP](https://github.com/aws/aws-php-sns-message-validator). Files SDK normalized JSON whitespace and assembled additional unsigned examples.
- [Supabase](supabase/SOURCES.md) assembles database webhook payloads using definitions in [Supabase](https://github.com/supabase/supabase), copyright 2024 Supabase.
- [Tigris](tigris/SOURCES.md) includes the notification example from [Tigris documentation](https://github.com/tigrisdata/tigris-os-docs) with separate example headers.

Applicable portions of the [Java notice](https://github.com/aws/aws-sdk-java-v2/blob/master/NOTICE.txt) and [Ruby notice](https://github.com/aws/aws-sdk-ruby/blob/version-3/NOTICE.txt) follow.

```text
AWS SDK for Java 2.0
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.

This product includes software developed by
Amazon Technologies, Inc (http://www.amazon.com/).

AWS SDK for Ruby
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
```

## Other SDK examples and documentation

The [collected license texts](../../../../../licenses/fixtures.txt) include the copyright and permission notices for these sources.

- [Appwrite](appwrite/SOURCES.md) uses [Appwrite](https://github.com/appwrite/appwrite) model examples and webhook definitions under the BSD license.
- [B2](b2/SOURCES.md) uses [Backblaze examples](https://www.backblaze.com/company/policy/using-b2-code), [B2 Java SDK](https://github.com/Backblaze/b2-sdk-java) vectors and a [B2listen](https://github.com/backblaze-b2-samples/b2listen) delivery under MIT.
- [Cloudinary](cloudinary/SOURCES.md) and [UploadThing](uploadthing/SOURCES.md) use MIT test material from the [Cloudinary Node SDK](https://github.com/cloudinary/cloudinary_npm) and [UploadThing](https://github.com/pingdotgg/uploadthing). The Cloudinary upload, rename and deletion events are synthetic. Its separate signing examples retain the documented test values.
- [Azure](azure/SOURCES.md) and [R2](r2/SOURCES.md) use code examples from [Microsoft](https://github.com/MicrosoftDocs/azure-docs) and [Cloudflare](https://github.com/cloudflare/cloudflare-docs) under MIT. Their documentation text is available under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- [S3](s3/SOURCES.md) includes [Powertools for AWS Lambda (Python)](https://github.com/aws-powertools/powertools-lambda-python) test data under MIT-0.

[Google Cloud documentation](gcs/SOURCES.md) contributed examples and descriptions of Pub/Sub and Eventarc. See [Google's site policies](https://developers.google.com/terms/site-policies) for the [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) documentation terms and Apache 2.0 code sample terms where indicated.

[Amazon S3](s3/SOURCES.md) and [SNS](sns-http/SOURCES.md) also use examples from Amazon Web Services documentation. The [AWS Site Terms](https://aws.amazon.com/terms/) specify [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) for documentation and [MIT-0](https://opensource.org/license/mit-0) for code in it. Adaptations of covered documentation remain under CC BY-SA 4.0.

The [Storj examples](s3-compatible/SOURCES.md) in `storj-event.json` and `storj-test-event.json` come from Storj's [Bucket Event Notifications with Google Pub/Sub](https://storj.dev/dcs/buckets/bucket-eventing). The example values are unchanged. The [Storj documentation license](https://github.com/storj/docs/blob/main/LICENSE) is [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/), which also applies to adaptations of these examples. The MinIO, Wasabi and RustFS payloads are synthetic.
