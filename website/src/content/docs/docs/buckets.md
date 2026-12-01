---
title: Buckets
description: Create an S3-compatible Bucket, read its endpoint and access key, and use it with any S3 client.
---

A Bucket is an S3-compatible container for objects, stored in three Sites.
What it offers and what it leaves out is on the
[Object storage product page](/object-storage/).

## Create

Create a Bucket on the dashboard's Project page, with `oup`:

```sh
oup bucket create acme-uploads
```

or through the API, here with the [SDK](/docs/reference/sdk/):

```ts
const bucket = await client.createBucket(projectId, { name: 'acme-uploads' });
if (bucket.ok) {
    console.log(bucket.value.access);
}
```

The name is a hostname label: 3 to 63 lowercase letters, digits and
hyphens, neither starting nor ending with a hyphen. It must not be taken by
any Bucket of any customer.

## Access

A Bucket comes with what an S3 client needs:

| Field | Value |
| --- | --- |
| `endpoint` | `https://<name>.s3.openupstream.app` |
| `region` | `garage` |
| `accessKeyId`, `secretAccessKey` | a key that reads and writes this Bucket and no other |

`getBucket` returns them again at any time. The dashboard shows the
endpoint and never the key. `oup` hands the key out in two ways:

```sh
oup bucket export-env acme-uploads   # writes the variables into .env, without showing the secret
oup bucket show-access-key acme-uploads   # prints the key's id and its secret
```

`export-env` writes `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`,
`AWS_REGION`, `AWS_DEFAULT_REGION`, `AWS_ENDPOINT_URL_S3` and `BUCKET_NAME`,
of which recent AWS SDKs read all but `BUCKET_NAME` by themselves. The AWS
CLI also needs
`aws configure set default.s3.addressing_style virtual`.

An API key that may only read gets the key's id and not its secret, since
the Bucket's key may write.

The Bucket is in the hostname (virtual-hosted style); path-style requests
are not served. Most S3 clients put the Bucket's name in front of the
endpoint themselves, so they take the endpoint without it:

```ts
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

const s3 = new S3Client({
    endpoint: 'https://s3.openupstream.app',
    region: 'garage',
    credentials: { accessKeyId, secretAccessKey },
});
await s3.send(new PutObjectCommand({ Bucket: 'acme-uploads', Key: 'hello.txt', Body: 'hello' }));
```

A Service reaches its Project's Buckets at the same public hostname.
Unlike a Database's URL, a Bucket's key is not put into the environment:
store the endpoint and the key as [Secrets](/docs/secrets/) to hand them
to your containers.

## Uploads from the browser (CORS)

A page on your own domain may send requests to a Bucket, such as an upload
to a presigned URL, only if the Bucket's CORS rules allow the page's
origin. A new Bucket has no rules. Set them with the Bucket's key and any
S3 tool, in S3's own syntax:

```sh
aws s3api put-bucket-cors --bucket acme-uploads --cors-configuration '{
  "CORSRules": [{
    "AllowedOrigins": ["https://app.example.com", "http://localhost:5173"],
    "AllowedMethods": ["PUT"],
    "AllowedHeaders": ["content-type"],
    "ExposeHeaders": ["ETag"]
  }]
}'
```

`get-bucket-cors` shows the rules and `delete-bucket-cors` removes them.

- An origin matches exactly or as `*`; a pattern such as
  `https://*.example.com` matches nothing.
- List every request header the page sends in `AllowedHeaders`. An upload
  with a `Content-Type` such as `application/pdf` needs `content-type`.
- `MaxAgeSeconds` is stored and not sent, so browsers cache a preflight for
  their own default time.
- When signing the URL with a recent AWS SDK, create the client with
  `requestChecksumCalculation: 'WHEN_REQUIRED'`: otherwise the URL names a
  checksum of an empty body and the upload is refused (`InvalidDigest`).

The Bucket's key cannot delete the Bucket or change its website settings
through the S3 API: both answer `AccessDenied`. Delete a Bucket as below;
a [Route](/docs/domains/) makes it a website.

## Limits

- A single request has to finish within 60 seconds. Upload large files in
  parts, which S3 clients do by default.
- There are no event notifications.

## List and delete

```sh
oup bucket list
oup bucket show acme-uploads
oup bucket delete acme-uploads
```

`oup bucket show` prints the endpoint, the region and the key's id, not
its secret. The dashboard's Project page lists the Buckets with their
endpoints and the addresses Routes serve them at, and creates and deletes
them.

Deleting a Bucket deletes every object in it, and nothing is kept. A Bucket
that a Route still serves cannot be deleted; delete the Route first.
