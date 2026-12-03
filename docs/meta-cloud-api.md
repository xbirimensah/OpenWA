# WhatsApp Cloud API Engine (fork)

The `meta-cloud-api` engine drives a WhatsApp Business number through Meta's official Cloud API (the Graph API at `https://graph.facebook.com/<version>`), instead of a linked WhatsApp Web device. It is a fork feature: upstream declined it in issue #2095.

It is an instance-wide engine, like the other two. A deployment that sets `ENGINE_TYPE=meta-cloud-api` runs every session on the Cloud API. To use the Cloud API next to a whatsapp-web.js or Baileys deployment, run a second OpenWA instance with its own data directory and port.

Statements below that come from Meta's documentation link to it. Anything marked **Unverified** is this fork's reading, not something Meta's pages confirm. Check it before you rely on it.

## What it does and does not do

**Supported** (each maps to one Graph call):

| Engine method                                                                                           | Graph call                                                                                                                        |
| ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `initialize` (session start)                                                                            | `GET /{phone-number-id}?fields=display_phone_number,verified_name,quality_rating,whatsapp_business_manager_messaging_limit`       |
| `sendTextMessage`, `replyToMessage`                                                                     | `POST /{phone-number-id}/messages`, type `text`; a reply sets `context.message_id`                                                |
| `sendImageMessage`, `sendVideoMessage`, `sendAudioMessage`, `sendDocumentMessage`, `sendStickerMessage` | media by URL is sent as `link`; base64 media is uploaded first with `POST /{phone-number-id}/media` and sent by `id`              |
| `sendLocationMessage`, `sendContactMessage`, `reactToMessage`                                           | `POST /{phone-number-id}/messages`, types `location`, `contacts`, `reaction`                                                      |
| `sendSeen`                                                                                              | `POST /{phone-number-id}/messages` with `status: "read"` for the given message ids, or for the newest inbound message of the chat |
| `getQRCode`, `getStatus`, `getPhoneNumber`, `getPushName`                                               | local state; there is no QR code, `getQRCode` returns `null`                                                                      |
| `disconnect`, `logout`, `destroy`, `forceDestroy`                                                       | local only: the number is released by this process, nothing is sent to Meta                                                       |

Two engine-specific routes exist on this engine only (see [Templates](#templates)).

**Not supported** (501 `ENGINE_NOT_SUPPORTED`): groups, channels, status posts, labels, polls, albums, catalogs and products, chat lists and history, contacts and profile pictures, block lists, presence and typing indicators, message edit, delete, forward, pin and star, call links, pairing codes, and number lookups (`checkNumberExists`, `getNumberId`). The Cloud API has no endpoint for most of them; for the rest (typing indicators, for example) this fork has not built one. `META_CLOUD_SUPPORTED_METHODS` in `src/engine/engine-capability-matrix.ts` is the exact list of supported methods; `docs/29-engine-capability-matrix.md` covers the two upstream engines only.

Because the Cloud API offers no chat list or history, the dashboard's chat views show only what this instance stored from the webhook and from its own sends.

## Setup

### 1. Meta side

1. Create a Meta app with the WhatsApp product, and add or migrate a business phone number into a WhatsApp Business Account (WABA). Note the **phone number id** and the **WABA id** from WhatsApp Manager or the app dashboard.
2. Create a **system user** in the business portfolio and generate a token for the app. Meta's access-token guide says to assign the app these permissions: `business_management`, `whatsapp_business_management` and `whatsapp_business_messaging` ([Access tokens](https://developers.facebook.com/documentation/business-messaging/whatsapp/access-tokens)). The system user also needs Partial or Full asset access to the WABA; without it the endpoints answer Meta error 200, which is not HTTP 200.
   `whatsapp_business_messaging` covers sending. `whatsapp_business_management` covers the template list and the `subscribed_apps` call. **Unverified:** whether `business_management` is needed for a single, self-owned WABA; the guide lists it without saying.
3. Configure the webhook in the app dashboard (WhatsApp, Configuration):
   - Callback URL: `https://<your-host>/api/meta-cloud/webhook`. Meta requires a valid TLS certificate; self-signed certificates are not supported ([Create a webhook endpoint](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/create-webhook-endpoint)).
   - Verify token: the value of `META_WEBHOOK_VERIFY_TOKEN`.
   - Subscribe the `messages` field. It carries both inbound messages and the sent, delivered, read and failed statuses.
4. Subscribe the app to the WABA, once per WABA:

   ```bash
   curl -X POST "https://graph.facebook.com/v27.0/<WABA_ID>/subscribed_apps" \
     -H "Authorization: Bearer <SYSTEM_USER_TOKEN>"
   ```

   Notifications reach an app only if it is subscribed to that WABA and has permission to edit it. `GET /<WABA_ID>/subscribed_apps` lists the subscribed apps ([Manage webhooks](https://developers.facebook.com/documentation/business-messaging/whatsapp/solution-providers/manage-webhooks), [subscribed_apps reference](https://developers.facebook.com/docs/graph-api/reference/whats-app-business-account/subscribed_apps)).

### 2. OpenWA side

Environment variables (all optional at boot; see `.env.example`):

| Variable                    | Default                          | Meaning                                                                                                   |
| --------------------------- | -------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `ENGINE_TYPE`               | `whatsapp-web.js`                | Set to `meta-cloud-api`. The webhook routes are mounted only then.                                        |
| `META_APP_SECRET`           | unset                            | The app secret, used to verify `X-Hub-Signature-256`. Unset means every webhook POST is refused with 401. |
| `META_WEBHOOK_VERIFY_TOKEN` | unset                            | Your own random string, also entered in the app dashboard. Unset means the handshake is refused with 403. |
| `META_GRAPH_VERSION`        | `v27.0`                          | Graph API version, validated as `v<major>.<minor>`.                                                       |
| `META_CLOUD_CONFIG_FILE`    | `./data/meta-cloud/numbers.json` | The per-session number file below.                                                                        |

Both secrets missing only warns at boot (by variable name, never value), so the instance still starts and can send.

The numbers file maps a session (by id or by name; the id is tried first) to its number:

```json
{
  "sales": {
    "phoneNumberId": "106540352242922",
    "wabaId": "102290129340398",
    "accessTokenEnv": "META_TOKEN_SALES"
  },
  "0b9d1c5e-2f0a-4a3e-9c1d-6f2b7e8a9c10": {
    "phoneNumberId": "109876543210987",
    "wabaId": "102290129340398",
    "accessToken": "EAAG..."
  }
}
```

- `phoneNumberId` and `wabaId` are the numeric ids from Meta.
- Give either `accessToken` (the token itself) or `accessTokenEnv` (the name of an environment variable that holds it). `accessTokenEnv` keeps the token out of the file.
- If the file is missing, OpenWA creates it as `{}` with mode `0600` in a `0700` directory on the first session start. A looser mode on an existing file is tightened to `0600`.
- Tokens are never logged and never returned by any API or dashboard view. Error messages name the session and field, never a value.
- One number can be driven by one running session at a time; a second session on the same `phoneNumberId` fails to start.

Then create a session whose name (or id) is a key of the file and start it. There is no QR step: the start validates the number with Graph and the session becomes ready with the number and its verified name. A refused token answers 502 (so it does not read as your own API key failing); a session missing from the file answers 400.

## Webhook

- `GET /api/meta-cloud/webhook` answers Meta's handshake. When `hub.mode` is `subscribe` and `hub.verify_token` matches, it returns `hub.challenge` with status 200, as Meta specifies; otherwise 403.
- `POST /api/meta-cloud/webhook` verifies `X-Hub-Signature-256`: an HMAC-SHA256 of the request body keyed with the app secret, compared in constant time against the value after `sha256=` ([Create a webhook endpoint](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/create-webhook-endpoint)). The HMAC is computed over the raw bytes received, not over re-serialized JSON. A missing or wrong signature answers 401.
- Both routes are public (no API key), because Meta cannot send one. Nothing else under `/api` becomes public: the e2e suite `test/meta-cloud-webhook.e2e-spec.ts` checks that other routes, the template routes included, still answer 401 without a key. The POST is exempt from the per-IP rate limit (Meta delivers from shared addresses); the signature is its gate. The GET stays rate-limited.
- Each change is routed by `metadata.phone_number_id` to the session that drives that number. A notification for a number no running session drives is answered 200 and dropped.
- The route answers 200 before the notification is processed. Meta retries a delivery that does not get 200 for up to 7 days, and retries can produce duplicates ([Webhooks overview](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/overview)). The engine drops a message id it has already seen, in memory (the last 5,000 per session), so a duplicate that arrives after a restart is not caught there.

Inbound mapping:

| Cloud API type                                         | OpenWA message                                           |
| ------------------------------------------------------ | -------------------------------------------------------- |
| `text`                                                 | `text`                                                   |
| `image`, `video`, `document`, `sticker`                | same type, caption as body, media downloaded (see below) |
| `audio`                                                | `voice` when Meta marks it `voice: true`, else `audio`   |
| `location`                                             | `location` with latitude, longitude, name, address, url  |
| `contacts`                                             | `contact`, body is one vCard per shared contact          |
| `interactive` (`button_reply`, `list_reply`), `button` | `text`, body is the tapped title, `button: { id, text }` |
| `reaction`                                             | a reaction event; a removed reaction has an empty emoji  |
| anything else                                          | `unknown`                                                |

Status notifications map to delivery acks: `sent`, `delivered`, `read` (and `played`, for voice notes, to `read`), `failed`. A failed status is logged with Meta's error code and title.

Inbound media is fetched with `GET /{media-id}` and then downloaded with the bearer token, under the same switches and caps as the other engines (`MEDIA_DOWNLOAD_*`). Media over the cap arrives as an omitted marker with its size. The token is only ever sent to Meta hosts (`*.fbsbx.com`, `*.facebook.com`, `*.whatsapp.net`, `*.fbcdn.net`). **Unverified:** that this list covers every media host Meta uses; a media URL on another host is omitted, not fetched.

A sender who uses a WhatsApp username and no phone number arrives with a business-scoped user id instead of `wa_id`. **Unverified:** this fork addresses such a chat as `<user_id>@bsuid` and replies to it through the `recipient` field. Other parts of OpenWA may not recognize that chat id kind.

## The 24-hour window and templates

When a user messages the business, a 24-hour customer service window opens; each further message from the user resets it. Inside the window any message type can be sent. Once it closes, only pre-approved template messages can be sent ([Send messages](https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/send-messages)).

A send outside the window fails with Meta error 131047. This engine answers it as 422 with the message `Template required: ...`, pointing at the template route below.

### Templates

Upstream's template module stores OpenWA's own text templates and already owns `POST /api/sessions/{sessionId}/messages/send-template`. WhatsApp templates therefore live on separate routes, which exist only on this engine and require an API key:

- `GET /api/sessions/{sessionId}/meta-templates?limit=&after=&status=` lists the WABA's templates (`GET /{waba-id}/message_templates`) with `id`, `name`, `status`, `category`, `language` and `components`, plus an `after` cursor for the next page. Capability `templates:read`, role operator.
- `POST /api/sessions/{sessionId}/meta-templates/send` with `{ "chatId": "491511234567@c.us", "name": "hello_world", "language": "en_US", "components": [...] }` sends one. Capability `messages:send`, role operator, chat-scoped like the other send routes.

`components` is passed to Meta unchanged. **Unverified:** the request body is built as `type: "template"`, `template: { name, language: { code }, components }`. That is the shape Meta's examples use, but the Send messages page this fork read does not show a template example. A template send is not stored as a message row, so its status acks may find no row to update.

Templates are created and approved in WhatsApp Manager; this fork has no route to create or edit them.

## Messaging limits and quality rating

From Meta's [Messaging limits](https://developers.facebook.com/documentation/business-messaging/whatsapp/messaging-limits) page:

- A messaging limit is the number of unique WhatsApp users a business can deliver messages to outside customer service windows, in a moving 24-hour period. New business portfolios start at 250, and the levels are 2,000, 10,000, 100,000 and unlimited.
- The first step up comes from business verification, partner verification, or delivering 2,000 messages outside service windows to unique users within 30 days with high-quality templates. From 2,000 on, a portfolio that used at least half its limit in the last 7 days, with high-quality messages, moves up one level within 6 hours.
- Meta's page calls the limit portfolio-level (shared by all the portfolio's numbers) while reading it per phone number. Read it with the `whatsapp_business_manager_messaging_limit` field; `messaging_limit_tier` is deprecated.

This engine reads `quality_rating` and `whatsapp_business_manager_messaging_limit` once, at session start, and logs them. It does not enforce or track the limit itself, and it does not watch the quality or limit webhooks.

## Running alongside a BSP such as Superchat

What Meta documents:

- An app has one webhook callback URL. More than one app can be subscribed to the same WABA, and each subscribed app receives its notifications; retries go to every subscribed app ([Manage webhooks](https://developers.facebook.com/documentation/business-messaging/whatsapp/solution-providers/manage-webhooks)). An alternate callback URL can be set per WABA or per phone number ([Webhook overrides](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/override/)).

What follows from that, **Unverified** until tested on your account:

- The safest split is by number: give OpenWA its own number (and, ideally, its own WABA) and leave the BSP's numbers with the BSP. Each OpenWA session drives exactly one number, so the BSP's numbers are untouched as long as they are not in the numbers file.
- Sharing one number between OpenWA and a BSP means two systems answer the same customers: both see inbound messages (if both apps are subscribed), both can send, and neither sees the other's replies in its inbox. Send-side access also depends on who owns the WABA. If the BSP created it in its own portfolio, your system user may not be able to get asset access to it at all.
- Do not change the WABA-level callback override if the BSP set one: that override sends the BSP's traffic to your URL. Use your own app's callback URL instead.
- A number registered on the Cloud API cannot also be used as a linked device in the WhatsApp app, unless it is onboarded through Meta's coexistence flow. That flow is not covered here.

## Limits of this fork's implementation

- The engine is per process: the number registry and the duplicate filter live in memory. Run one OpenWA process per set of numbers. In a multi-node deployment, the webhook must reach the node that runs the session.
- No typing indicator, no history import, no contact or chat sync.
- Template sends are not persisted as message rows.
- Graph errors are mapped to clear statuses: 131047 to 422 (template required), rate and pair-rate limits to 429, invalid parameters and unsupported media to 400, recipient or eligibility problems to 422, token and account problems to 502. The response carries `metaError: { code, subcode, fbtraceId }` for Meta support.
