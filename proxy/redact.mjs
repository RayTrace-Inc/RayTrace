/**
 * Masks secrets in recorded text before it is stored or exported (#175).
 *
 * Traces carry whatever the agent saw and said: API keys pasted into prompts,
 * tokens a command printed, Authorization headers, values read from .env
 * files. This module finds them and replaces each one with a typed marker,
 * `[REDACTED:github_token]`, so a trace still reads naturally ("the agent
 * exported a GitHub token") without the token itself.
 *
 * Three kinds of rule, applied in this order:
 *
 * 1. Known formats. Providers give their secrets recognisable prefixes and
 *    shapes (ghp_, AKIA, sk-ant-, xoxb-, JWTs, PEM key blocks). These are
 *    matched wherever they appear.
 * 2. Exact values from the project's .env files (`envValues`). A value the
 *    user stored as a secret is masked even if it has no known shape.
 * 3. Assignments. A long, high-entropy value right after a word like key,
 *    token, secret or password (`API_KEY=...`, `"token": "..."`). Entropy
 *    keeps ordinary settings (`token_limit = 4096`, `password: changeme`)
 *    readable.
 *
 * False positives cost readability, so the rules are deliberately narrow:
 * git SHAs and UUIDs are never treated as secrets on their own (only under a
 * name that can mean nothing but a credential, like `DD_API_KEY`), and the
 * assignment rule ignores references (`$VAR`, `${VAR}`, `process.env.X`),
 * placeholders and paths.
 *
 * Redaction is idempotent: running it over already-redacted text changes
 * nothing, so it is safe to apply at every write.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/** Marker used in place of a secret. */
export const marker = (type) => `[REDACTED:${type}]`;

const MARKER = /\[REDACTED:[a-z0-9_]+\]/i;

/**
 * Known secret formats. Order matters: more specific rules come first so a
 * value is labelled by the most precise type (an Anthropic key is also
 * shaped like an `sk-` key).
 *
 * `group` names the capture group holding the secret when the pattern also
 * matches context around it (a header name, an assignment); otherwise the
 * whole match is the secret.
 */
/**
 * Fixed-prefix provider tokens (#728). One list for both redactors: the trace
 * masks each as `[REDACTED:<type>]` and `raytrace report` reuses the patterns.
 * Short generic prefixes (`key-`, `fc-`, `ico-`, `SK`, `xai-`, `pat.`) must start
 * a word of their own: `\b` also matches after a hyphen, which would take the
 * hash in a cache name like `cache-key-<md5>`.
 */
export const PROVIDER_TOKENS = [
  ['docker_hub_token', /\bdckr_(?:pat|oat)_[A-Za-z0-9_-]{27,}(?![A-Za-z0-9_-])/g],
  // GitLab tokens other than `glpat-`: runner, deploy, CI job, trigger, feed, mail, SCIM, OAuth app secret.
  ['gitlab_token', /\bgl(?:rt|rtr|dt|cbt|ptt|ft|imt|soat|oas)-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g],
  ['posthog_key', /\bphx_[A-Za-z0-9_]{43}\b/g],
  ['sonarqube_token', /\bsq[pua]_[a-f0-9]{40}\b/g],
  ['buildkite_token', /\bbkua_[a-f0-9]{40}\b/g],
  ['rubygems_key', /\brubygems_[a-f0-9]{48}\b/g],
  ['flyio_token', /\bfo1_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g],
  ['flyio_token', /\bfm(?:1[ar]|2)_[A-Za-z0-9+/]{100,}={0,3}/g],
  ['langsmith_key', /\blsv2_(?:pt|sk)_[a-f0-9]{32}_[a-f0-9]{10}\b/g],
  ['notion_token', /\bntn_[A-Za-z0-9]{40,}\b/g],
  ['grafana_cloud_token', /\bglc_[A-Za-z0-9+/]{32,400}={0,2}(?![A-Za-z0-9+/=])/g],
  ['dynatrace_token', /\bdt0c01\.[A-Z0-9]{24}\.[A-Z0-9]{64}\b/g],
  ['readme_key', /\brdme_[a-z0-9]{70}\b/g],
  ['prefect_key', /\bpnu_[A-Za-z0-9]{36}\b/g],
  ['infracost_key', /(?<![A-Za-z0-9_-])ico-[A-Za-z0-9]{32}\b/g],
  ['scalingo_token', /\btk-us-[A-Za-z0-9_-]{48}(?![A-Za-z0-9_-])/g],
  ['frameio_token', /\bfio-u-[A-Za-z0-9_=-]{64}(?![A-Za-z0-9_=-])/g],
  ['flutterwave_key', /\bFLWSECK(?:_TEST)?-[a-f0-9]{32}-X\b/g],
  ['cloudflare_origin_ca_key', /\bv1\.0-[a-f0-9]{24}-[a-f0-9]{146}\b/g],
  ['twilio_api_key', /(?<![A-Za-z0-9_-])SK[0-9a-fA-F]{32}\b/g],
  ['typeform_token', /\btfp_[A-Za-z0-9_.=-]{59}(?![A-Za-z0-9_.=-])/g],
  ['harness_token', /(?<![A-Za-z0-9_-])(?:pat|sat)\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9]{24}\.[A-Za-z0-9]{20}\b/g],
  ['circleci_token', /\bCCIPAT_[A-Za-z0-9]{22}_[a-f0-9]{40}\b/g],
  ['e2b_api_key', /\be2b_[A-Za-z0-9]{40}\b/g],
  ['firecrawl_key', /(?<![A-Za-z0-9_-])fc-[a-f0-9]{32}\b/g],
  ['xai_api_key', /(?<![A-Za-z0-9_-])xai-[A-Za-z0-9]{80}\b/g],
  ['mailgun_key', /(?<![A-Za-z0-9_-])key-[a-f0-9]{32}\b/g],
];

export const DEFAULT_RULES = [
  {
    type: 'private_key',
    pattern: /-----BEGIN ((?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?)-----[\s\S]*?-----END \1-----/g,
  },
  // Credential files an agent reads while it works (`cat ~/.netrc`,
  // `~/.docker/config.json`, `~/.m2/settings.xml`, a kubeconfig) and cookie
  // headers it sends or prints. Their secrets sit where the assignment rule
  // can't see them: after a space instead of `=`, inside XML, or under names
  // that aren't secret words on their own (`auth`, `sessionid`).
  // A kubeconfig's client key is a base64 PEM private key.
  { type: 'private_key', pattern: /(\bclient-key-data(?:\\*["'])?\s*:\s*(?:\\*["'])?)([A-Za-z0-9+/]{20,}={0,2})/g, group: 2 },
  // .netrc: `machine HOST login USER password SECRET`, in either order, one
  // line or several (newlines may arrive JSON-escaped as `\n`). Anchored on
  // `machine`/`default` plus `login`, so prose like "the default password
  // is ..." stays readable.
  {
    type: 'netrc_password',
    pattern: /((?:\bmachine(?:\s|\\[nrt])+(?:[^\s\\]|\\(?![nrt]))+|(?:(?<=^)|(?<=[\n"'`])|(?<=\\n))[ \t]{0,8}default)(?:\s|\\[nrt])+(?:(?:account|port)(?:\s|\\[nrt])+(?:[^\s\\]|\\(?![nrt]))+(?:\s|\\[nrt])+)*login(?:\s|\\[nrt])+(?:[^\s\\]|\\(?![nrt]))+(?:\s|\\[nrt])+(?:(?:account|port)(?:\s|\\[nrt])+(?:[^\s\\]|\\(?![nrt]))+(?:\s|\\[nrt])+)*password(?:\s|\\[nrt])+)((?:[^\s\\]|\\(?![nrt]))+)/gm,
    group: 2,
    test: (value) => !/^\$/.test(value),
  },
  {
    type: 'netrc_password',
    pattern: /((?:\bmachine(?:\s|\\[nrt])+(?:[^\s\\]|\\(?![nrt]))+|(?:(?<=^)|(?<=[\n"'`])|(?<=\\n))[ \t]{0,8}default)(?:\s|\\[nrt])+(?:(?:account|port)(?:\s|\\[nrt])+(?:[^\s\\]|\\(?![nrt]))+(?:\s|\\[nrt])+)*password(?:\s|\\[nrt])+)((?:[^\s\\]|\\(?![nrt]))+)(?=(?:\s|\\[nrt])+(?:(?:account|port)(?:\s|\\[nrt])+(?:[^\s\\]|\\(?![nrt]))+(?:\s|\\[nrt])+)*login(?:\s|\\[nrt])+(?:[^\s\\]|\\(?![nrt]))+)/gm,
    group: 2,
    test: (value) => !/^\$/.test(value),
  },
  // .pgpass: `hostname:port:database:username:password`, one entry per line.
  // A numeric or `*` port distinguishes an entry from ordinary colon-separated
  // text (`a:b:c:d:e`, `/etc/passwd:root:x:0:0`). A field may escape a colon as
  // `\:`. Only the password is a capture group, so the first four fields stay
  // readable; references and earlier markers are left alone. Anchored per line
  // so a long line without a colon is scanned once, not from every quote.
  {
    type: 'pgpass_password',
    pattern: /^[ \t]{0,8}(?![ \t])(?!#)(?=[^:\r\n]*[^\d:\r\n])((?:[^:\\\s]|\\[:\\])+):(?:\d{1,5}|\*):((?:[^:\\\s]|\\[:\\])+):((?:[^:\\\s]|\\[:\\])+):((?:[^:\\\r\n]|\\[:\\])+)(?=$|[\r\n])/gm,
    group: 4,
    test: (value) => !REFERENCE.test(value) && !/^\[REDACTED/i.test(value),
  },
  // Docker's config.json stores registry logins as base64("user:password").
  {
    type: 'docker_auth',
    pattern: /((?<!\\)\\*"auth\\*"\s*:\s*\\*")([A-Za-z0-9+/]{8,}={0,2})(?=\\*")/g,
    group: 2,
    test: (value) => /^[^:\s]+:\S/.test(Buffer.from(value, 'base64').toString('utf8')),
  },
  // Maven settings.xml, NuGet.config and similar keep passwords as elements.
  {
    type: 'xml_password',
    pattern: /(<(password|passphrase|privateKeyPassphrase|ClearTextPassword)>)([^<]+)(?=<\/\2>)/gi,
    group: 3,
    test: (value) => value.trim() !== '' && !/^\s*\$\{/.test(value),
  },
  // Session cookies are bearer credentials. A `Cookie:` header's value is
  // name=value pairs; `Set-Cookie:` keeps its name and attributes readable.
  // Typed `secret`, like the curl `-H "Cookie: ..."` value in redactFlagSecrets.
  {
    type: 'secret',
    pattern: /((?<![\w-])Cookie(?:\\*["'])?\s*:\s*(?:\\*["'])?)([^\r\n"'\\]{1,})/gi,
    group: 2,
    test: (value) => /[^=\s;]=[^=\s;]/.test(value),
  },
  {
    type: 'secret',
    pattern: /(\bSet-Cookie(?:\\*["'])?\s*:\s*(?:\\*["'])?[^=;\s"'\\]+=)([^;\r\n"'\\]{1,})/gi,
    group: 2,
  },
  { type: 'github_token', pattern: /\bgithub_pat_[A-Za-z0-9_]{60,255}\b/g },
  { type: 'github_token', pattern: /\bgh[pousr]_[A-Za-z0-9]{36,255}\b/g },
  { type: 'anthropic_key', pattern: /\bsk-ant-(?:api|admin)\d{2}-[A-Za-z0-9_-]{20,}/g },
  { type: 'anthropic_key', pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { type: 'openrouter_key', pattern: /\bsk-or-[A-Za-z0-9_-]{16,}/g },
  // Real keys always mix in digits; requiring one keeps kebab-case slugs
  // that happen to start with `sk-` readable. The digit check runs via `test`
  // rather than a `(?=[A-Za-z_-]*\d)` lookahead so repeated `sk-` runs stay O(N).
  { type: 'openai_key', pattern: /\bsk-(?:proj-|svcacct-|admin-)?(?!ant-)[A-Za-z0-9_-]{20,}/g, test: (match) => /\d/.test(match) },
  { type: 'google_api_key', pattern: /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g },
  { type: 'gitlab_token', pattern: /\bglpat-[A-Za-z0-9_-]{20,}/g },
  { type: 'npm_token', pattern: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { type: 'huggingface_token', pattern: /\bhf_[A-Za-z0-9]{30,}\b/g },
  { type: 'sendgrid_key', pattern: /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g },
  { type: 'hubspot_token', pattern: /\bpat-(?:na1|eu1|ap1)-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\b/g },
  { type: 'airtable_token', pattern: /\bpat[A-Za-z0-9]{14}\.[a-f0-9]{64}\b/g },
  { type: 'digitalocean_token', pattern: /\bdo[opr]_v1_[a-f0-9]{64}\b/g },
  { type: 'doppler_token', pattern: /\bdp\.(?:st|ct|sa|pt|scim)\.(?:[a-z0-9_-]+\.)?[A-Za-z0-9_-]{24,}\b/g },
  { type: 'grafana_token', pattern: /\bglsa_[A-Za-z0-9]{32}_[a-f0-9]{8}\b/g },
  { type: 'linear_api_key', pattern: /\blin_api_[A-Za-z0-9]{32,}\b/g },
  { type: 'supabase_token', pattern: /\bsbp_[a-f0-9]{40}\b/g },
  { type: 'sentry_token', pattern: /\bsntry[su]_[A-Za-z0-9+/=_.-]{30,}(?![A-Za-z0-9+/=_.-])/g },
  { type: 'postman_api_key', pattern: /\bPMAK-[a-fA-F0-9]{24}-[a-fA-F0-9]{34}\b/g },
  { type: 'databricks_token', pattern: /\bdapi[a-f0-9]{32}(?:-\d+)?\b/g },
  { type: 'perplexity_key', pattern: /\bpplx-[A-Za-z0-9]{40,}\b/g },
  { type: 'planetscale_token', pattern: /\bpscale_(?:tkn|pw|oauth)_[A-Za-z0-9_.-]{32,}\b/g },
  { type: 'shopify_token', pattern: /\bshp(?:at|ca|pa|ss)_[a-fA-F0-9]{32}\b/g },
  { type: 'groq_api_key', pattern: /\bgsk_[A-Za-z0-9]{48,}\b/g },
  { type: 'replicate_token', pattern: /\br8_[A-Za-z0-9]{37,}\b/g },
  { type: 'tavily_api_key', pattern: /\btvly-[A-Za-z0-9-]{20,}\b/g },
  { type: 'tailscale_key', pattern: /\btskey-(?:auth|api|client)-[A-Za-z0-9_-]{20,}\b/g },
  { type: 'resend_api_key', pattern: /\bre_[A-Za-z0-9]{8}_[A-Za-z0-9]{24,}\b/g },
  { type: 'onepassword_token', pattern: /\bops_eyJ[A-Za-z0-9+/]{100,}={0,3}(?![A-Za-z0-9+/=_-])/g },
  { type: 'newrelic_api_key', pattern: /\bNRAK-[A-Z0-9]{27}\b/g },
  { type: 'axiom_token', pattern: /\bxa[ap]t-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\b/g },
  { type: 'vercel_token', pattern: /\bvcp_[A-Za-z0-9]{48,}\b/g },
  { type: 'vercel_integration_token', pattern: /\bvc[ki]_[A-Za-z0-9]{48,}\b/g },
  { type: 'brevo_api_key', pattern: /\bx(?:key|smtp)sib-[a-f0-9]{64}-[A-Za-z0-9]{16}\b/g },
  { type: 'cerebras_api_key', pattern: /(?<![A-Za-z0-9_-])csk-[A-Za-z0-9]{48}\b/g },
  { type: 'aws_bedrock_key', pattern: /\bABSK[A-Za-z0-9+/]{40,}={0,2}(?![A-Za-z0-9+/=_-])/g },
  { type: 'jfrog_reference_token', pattern: /\bcmVmdGtuOjAxOj[A-Za-z0-9+/=_-]{40,}(?![A-Za-z0-9+/=_-])/g },
  // `pypi-` followed by the base64 of a macaroon whose location is pypi.org.
  { type: 'pypi_token', pattern: /\bpypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{50,}/g },
  { type: 'launchdarkly_sdk_key', pattern: /(?<![A-Za-z0-9_-])sdk-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\b/g },
  { type: 'vault_token', pattern: /\bhv[sbr]\.[A-Za-z0-9_-]{24,}/g, test: (match) => /\d/.test(match) },
  // Also inside the Bot API URL, where it follows `bot` with no word boundary:
  // api.telegram.org/bot<token>/sendMessage, api.telegram.org/file/bot<token>/...
  { type: 'telegram_bot_token', pattern: /(?:\b|(?<=telegram\.org\/(?:file\/)?bot))\d{5,16}:A[A-Za-z0-9_-]{34}(?![A-Za-z0-9_-])/g },
  { type: 'discord_webhook', pattern: /https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_-]{60,}/g },
  { type: 'google_chat_webhook', pattern: /https:\/\/chat\.googleapis\.com\/v1\/spaces\/[A-Za-z0-9_-]+\/messages\?[^\s"'`<>]*\btoken=[A-Za-z0-9_.%-]+(?:&[^\s"'`<>]*)?/g },
  { type: 'teams_webhook', pattern: /https:\/\/[A-Za-z0-9-]+\.webhook\.office\.com\/webhookb2\/[A-Za-z0-9-]+@[A-Za-z0-9-]+\/IncomingWebhook\/[A-Za-z0-9]+\/[A-Za-z0-9-]+(?:\/[A-Za-z0-9-]+)?/g },
  { type: 'modrinth_token', pattern: /\bmrp_[A-Za-z0-9]{27,}\b/g },
  { type: 'google_oauth_token', pattern: /\bya29\.[A-Za-z0-9_-]{30,}/g },
  { type: 'atlassian_token', pattern: /\bATATT3xFfGF0[A-Za-z0-9_-]{30,}\b/g },
  { type: 'bitbucket_token', pattern: /(?<![A-Za-z0-9_-])ATCTT3xFfGN0[A-Za-z0-9_=-]{24,}(?![A-Za-z0-9_=-])/g },
  { type: 'heroku_token', pattern: /(?<![A-Za-z0-9_-])HRKU-[A-Za-z0-9_-]{24,}(?![A-Za-z0-9_-])/g },
  { type: 'figma_token', pattern: /\bfigd_[A-Za-z0-9_-]{32,}\b/g },
  { type: 'pinecone_api_key', pattern: /\bpcsk_[A-Za-z0-9_-]{32,}\b/g },
  { type: 'render_api_key', pattern: /\brnd_[A-Za-z0-9]{24,}\b/g },
  { type: 'netlify_token', pattern: /\bnfp_[A-Za-z0-9]{32,}\b/g },
  { type: 'stripe_key', pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g },
  { type: 'elevenlabs_api_key', pattern: /\bsk_[a-f0-9]{48}\b/g },
  { type: 'neon_api_key', pattern: /\bnapi_[A-Za-z0-9]{40,}\b/g },
  { type: 'octopus_api_key', pattern: /\bAPI-[A-Z0-9]{26}\b/g },
  { type: 'stripe_key', pattern: /\bwhsec_[A-Za-z0-9]{16,}\b/g },
  { type: 'slack_token', pattern: /\b(?:xoxe(?:\.xox[bp])?|xox[abposr])-[A-Za-z0-9-]{10,}/g },
  { type: 'slack_token', pattern: /(?<![A-Za-z0-9_-])xox[cd]-[A-Za-z0-9%._+-]{20,}(?![A-Za-z0-9%._+-])/g },
  { type: 'terraform_cloud_token', pattern: /\b[A-Za-z0-9]{14}\.atlasv1\.[A-Za-z0-9_-]{60,}\b/g },
  { type: 'dropbox_token', pattern: /\bsl\.(?:u\.)?[A-Za-z0-9_-]{80,}\b/g },
  { type: 'clojars_token', pattern: /\bCLOJARS_[a-f0-9]{60}\b/g },
  { type: 'slack_webhook', pattern: /https:\/\/hooks\.slack\.com\/(?:services|triggers)\/[A-Za-z0-9/_-]{20,}/g },
  { type: 'zapier_webhook', pattern: /https:\/\/hooks\.zapier\.com\/hooks\/catch\/\d+\/[A-Za-z0-9]{6,}\/?/g },
  { type: 'age_secret_key', pattern: /\bAGE-SECRET-KEY-1[QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L]{58}\b/g },
  { type: 'square_token', pattern: /\bsq0(?:atp|csp)-[A-Za-z0-9_-]{22,}\b/g },
  { type: 'mapbox_token', pattern: /\bsk\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{20,}\b/g },
  ...PROVIDER_TOKENS.map(([type, pattern]) => ({ type, pattern })),
  { type: 'aws_access_key_id', pattern: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g },
  {
    type: 'aws_secret_access_key',
    pattern: /(aws_?secret_?access_?key(?:\\*["'])?\s*[:=]\s*(?:\\*["'])?)([A-Za-z0-9/+=]{40})(?![A-Za-z0-9/+=])/gi,
    group: 2,
  },
  { type: 'jwt', pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  // Digest authentication uses comma-separated parameters, not one token.
  // Its response hash is a credential even when earlier fields are readable.
  {
    type: 'digest_authorization',
    pattern: /((?<![\w-])(?:Proxy-)?Authorization(?:\\*["'])?\s{0,64}[:=]\s{0,64}(?:\\*["'])?Digest\s{1,64}[^\r\n]{0,4096}?\bresponse\s{0,64}=\s{0,64}(?:\\*["'])?)([a-f0-9]{32,128})(?![a-z0-9])/gi,
    group: 2,
  },
  {
    type: 'authorization',
    // `Authorization: <scheme> credentials`. The scheme is a vendor's word:
    // `Bearer`, `Basic`, `SSWS` (Okta), `ApiKey`, `Token`, `Bot`, `Digest`,
    // `Negotiate`, `AWS4-HMAC-…`. It is still a list, because "any word" is not
    // selective enough to run over everything RayTrace stores -- source code and
    // prose are full of the shape:
    //
    //   const authorization = await getAuthorizationHeader(req);
    //   authorization = new AuthorizationConfig({});
    //
    // both of which read as `scheme` + `credential` to an any-word rule. An
    // unknown scheme is caught by the entropy gate below instead.
    //
    // The word before the header name must not be the tail of a longer
    // identifier -- `getAuthorization` is not `Authorization`. `$` is not
    // excluded from that lookbehind: `$authorization = "Bearer …"` (PHP, shell)
    // is a real credential that `main` masks, and with the scheme list an
    // assignment to `new AuthorizationService(...)` matches no scheme anyway.
    pattern: /((?<!\w)Authorization(?:\\*["'])?\s*[:=]\s*(?:\\*["'])?(?:Bearer|Basic|Token|Bot|Digest|Negotiate|SSWS|ApiKey|Api-Key|Splunk|AWS4-HMAC-[A-Z0-9]+|JWT|OAuth2?|HMAC)\s+)([A-Za-z0-9._~+/=:-]{8,})/gi,
    group: 2,
  },
  { type: 'authorization', pattern: /(\b(?:x-api-key|api-key|ocp-apim-subscription-key|x-functions-key)(?:\\*["'])?\s*[:=]\s*(?:\\*["'])?)([A-Za-z0-9._~+/=-]{16,})/gi, group: 2 },
  // A custom header whose name ends in a credential word: `X-Webhook-Secret`,
  // `X-Service-Token`, `X-Session-Key`. The prefix is bounded so a long header
  // name stays linear, and the value has to look generated so an ordinary
  // `X-Request-Key: abc` stays readable.
  { type: 'secret', pattern: /((?<![\w-])x-[\w-]{0,40}-(?:key|token|secret)(?:\\*["'])?\s*[:=]\s*(?:\\*["'])?)(?![\[$])([A-Za-z0-9._~+/=-]{8,})/gi, group: 2, test: (value) => looksLikeSecretValue(value) },
  // A bearer token outside an Authorization header: `TOKEN="Bearer …"`,
  // `-H "Bearer …"`, a client's error message. Only a generated-looking value,
  // so prose like "Bearer authentication" stays.
  { type: 'authorization', pattern: /(\bBearer\s+)([A-Za-z0-9._~+/-]{16,}=*)/gi, group: 2, test: (value) => looksLikeSecretValue(value) },
  // An Azure storage account key inside a connection string.
  { type: 'azure_storage_key', pattern: /(\bAccountKey=)([A-Za-z0-9+/]{86}==)/g, group: 2 },
  // The signature of a pre-signed URL (Azure SAS, S3, GCS): anyone holding the
  // URL can use it until it expires. The rest of the URL stays readable.
  { type: 'url_signature', pattern: /([?&](?:sig|X-Amz-Signature|X-Goog-Signature)=)([A-Za-z0-9%+/_-]{20,}={0,2})/gi, group: 2 },
];

// Words that mark the value after them as a secret, and the assignment shape
// around them: `NAME=value`, `name: value`, `"name": "value"`, including
// JSON-escaped quotes when values live inside serialized payloads.
// Scanned linearly around assignment operators (`:`, `=`, `:=`, `=>`) rather
// than via an unanchored backtracking regex so huge alphanumeric/base64 runs
// and repeated `secret_` identifiers stay strictly O(N).
const SINGLE_SECRET_END = /(?:api|access|secret|private|auth)key$|clientsecret$|secret$|token$|passwd$|password$|passphrase$|pwd$|credentials?$/i;

// A bare identifier that can only name a credential: `API_KEY`, `GITHUB_TOKEN`,
// `AWS_SECRET_ACCESS_KEY`, `NPM_TOKEN`. A credential is a secret by position,
// and a provider-issued key is often under 16 characters -- `abc123xyz789` is
// 12 at 3.58 bits -- so the default 16-character, 3.5-bit test let it through
// while the report redactor masked the same value.
//
// The ambiguous words only count in a name that is SCREAMING_CASE, the
// environment-variable convention. Lowercase in code is a declaration or an
// object key (`const token = response.token;`, `token: csrfToken,`), which is
// ordinary source and must stay readable. `secret`, `password` and the `*_key`
// compounds count in any case: `aws_secret_access_key` in a config file is a
// credential whatever its case.
const CREDENTIAL_NAME_UPPER = /^[A-Z0-9_-]*(?:TOKEN|SECRET|CLIENTSECRET|CREDENTIAL|CREDENTIALS|PASSWORD|PASSWD|PWD|API[_-]?KEY|PRIVATE[_-]?KEY|SECRET[_-]?KEY|ACCESS[_-]?KEY|AUTH[_-]?KEY)$/;
const CREDENTIAL_NAME = /^[A-Za-z0-9_-]*(?:secret|clientsecret|password|passwd|pwd)$|^[A-Za-z0-9_-]*(?:api|private|secret|access|auth)[_.-]?key$/i;
const COMPOUND_KEY_PREFIX = /(?:api|access|secret|private|auth|encryption|signing|master|hmac|jwt)$/i;
// `SMTP_PASS`, `DB_PW`: short password names, only as the name's last segment,
// so `BYPASS`, `PASS_RATE` and `pass_through` stay ordinary settings.
const LAST_SEGMENT_SECRET = /^(?:pass|pw|bearer)$/i;

const isAlnum = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isSep = (c) => c === 95 || c === 46 || c === 45; // _ . -
const isQuote = (c) => c === 34 || c === 39; // " '
const isSpace = (c, text, idx) => c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11
  || (c > 127 && /\s/.test(text[idx]));
const isValueStop = (c, text, idx) => isSpace(c, text, idx)
  || c === 34 || c === 39 || c === 96 || c === 44 || c === 59 || c === 41 || c === 125 || c === 93 || c === 92;

/**
 * Pulls `valueEnd` back over `;`, `|` or `&` glued to the end of an unquoted
 * value, so `-storepass X; ls` masks `X` and keeps `; ls` rather than joining
 * the next command onto this one. Only a separator that closes the word is
 * trimmed (followed by whitespace, a quote, a JSON escape or the end of the
 * text): observed commands are argv joined with spaces, so `Pa55&w0rd` has no
 * quotes to show the `&` belongs to the password, and it is masked whole.
 */
function trimTrailingShellSeparators(text, valueStart, valueEnd) {
  if (valueEnd < text.length) {
    const next = text.charCodeAt(valueEnd);
    if (!isSpace(next, text, valueEnd) && next !== 34 && next !== 39 && next !== 96 && next !== 92) return valueEnd;
  }
  let end = valueEnd;
  while (end > valueStart) {
    const c = text.charCodeAt(end - 1);
    if (c !== 59 && c !== 124 && c !== 38) break;
    end -= 1;
  }
  return end;
}

/** Checks whether the identifier immediately before an operator contains a
 * secret-word segment (`api_key`, `token`, `password`, etc.) in O(|ident|).
 * Returns the matched prefix start index, or -1 if none. */
function secretPrefixStart(text, identEnd, floor) {
  if (identEnd <= floor || !isAlnum(text.charCodeAt(identEnd - 1))) return -1;
  // Walk backward over alternating `[A-Za-z0-9]+` segments separated by single `[_.-]`.
  const segs = [];
  let end = identEnd;
  let pos = identEnd;
  while (pos > floor) {
    while (pos > floor && isAlnum(text.charCodeAt(pos - 1))) pos -= 1;
    segs.push([pos, end]);
    if (pos - 2 >= floor && isSep(text.charCodeAt(pos - 1)) && isAlnum(text.charCodeAt(pos - 2))) {
      pos -= 1;
      end = pos;
    } else {
      break;
    }
  }
  const tailStart = segs[segs.length - 1][0];
  if (LAST_SEGMENT_SECRET.test(text.slice(segs[0][0], segs[0][1]))) return tailStart;
  let midMatchStart = -1;
  for (let i = segs.length - 1; i >= 0; i -= 1) {
    const [s, e] = segs[i];
    const seg = text.slice(s, e);
    const single = SINGLE_SECRET_END.exec(seg);
    if (single) {
      if (single.index === 0) return tailStart;
      if (midMatchStart === -1) midMatchStart = s + single.index;
    }
    if (i > 0) {
      const sepCode = text.charCodeAt(e);
      if (sepCode === 95 || sepCode === 45) { // _ or - (not .)
        const [ns, ne] = segs[i - 1];
        if (ne - ns === 3 && text.slice(ns, ne).toLowerCase() === 'key') {
          const compound = COMPOUND_KEY_PREFIX.exec(seg);
          if (compound) {
            if (compound.index === 0) return tailStart;
            if (midMatchStart === -1) midMatchStart = s + compound.index;
          }
        }
      }
    }
  }
  return midMatchStart;
}

const quoteOpensValue = (text, j, n) => {
  if (j >= n || !isQuote(text.charCodeAt(j)) || j + 1 >= n) return false;
  if (isSpace(text.charCodeAt(j + 1), text, j + 1)) return false;
  let s = j + 1;
  while (s < n && ';|&)<>,'.includes(text[s])) s += 1;
  return !(s > j + 1 && (s === n || isSpace(text.charCodeAt(s), text, s) || isQuote(text.charCodeAt(s))));
};

/** Find the end of an assignment or spaced-flag value, preserving backslashes inside quotes. */
function scanQuotedBackslashRun(text, at, n, slashes, openQuote) {
  let s = 1;
  while (at + s < n && text.charCodeAt(at + s) === 92) s += 1;
  if (at + s < n && text.charCodeAt(at + s) === openQuote) {
    if (s === slashes || (s > slashes && (s - slashes) % (2 * (slashes + 1)) === 0)) {
      return { action: 'close', step: s };
    }
    if (s > slashes && (s - slashes) % (slashes + 1) === 0) {
      return { action: 'skip', step: s + 1 };
    }
    return { action: 'break', step: s };
  }
  return { action: 'skip', step: s };
}

function findValueEnd(text, valStart, openQuote, slashes, n) {
  let valEnd = valStart;
  if (openQuote) {
    let closed = false;
    while (valEnd < n) {
      const vc = text.charCodeAt(valEnd);
      if (vc === 10 || vc === 13) break;
      if (slashes === 0) {
        if (vc === openQuote) { closed = true; break; }
        if (vc === 92) {
          if (valEnd + 1 < n) { valEnd += 2; continue; }
          break;
        }
      } else if (vc === 92) {
        const res = scanQuotedBackslashRun(text, valEnd, n, slashes, openQuote);
        if (res.action === 'close') { closed = true; break; }
        if (res.action === 'break') break;
        valEnd += res.step;
        continue;
      }
      valEnd += 1;
    }
    if (closed) return valEnd;
    valEnd = valStart;
  }
  while (valEnd < n && !isValueStop(text.charCodeAt(valEnd), text, valEnd)) valEnd += 1;
  return valEnd;
}

/** Linear O(N) assignment-secret redactor. Every character is visited at most
 * once backward (bounded by `scanFloor`) and at most once forward. */
function redactAssignments(text, bump) {
  const n = text.length;
  let out = '';
  let outCursor = 0;
  let scanFloor = 0;

  for (let pos = 0; pos < n;) {
    const ch = text.charCodeAt(pos);
    if (ch !== 58 && ch !== 61) { pos += 1; continue; } // : or =
    const opStart = pos;
    const next = pos + 1 < n ? text.charCodeAt(pos + 1) : -1;
    const opEnd = (ch === 58 && next === 61) || (ch === 61 && next === 62) ? pos + 2 : pos + 1;

    // Scan backward from operator: \s* then optional \\*["'] then identifier.
    let i = opStart - 1;
    while (i >= scanFloor && isSpace(text.charCodeAt(i), text, i)) i -= 1;
    if (i >= scanFloor && isQuote(text.charCodeAt(i))) {
      i -= 1;
      while (i >= scanFloor && text.charCodeAt(i) === 92) i -= 1;
    }
    const identEnd = i + 1;
    const prefixStart = secretPrefixStart(text, identEnd, scanFloor);
    if (prefixStart === -1) {
      scanFloor = opEnd;
      pos = opEnd;
      continue;
    }

    // Scan forward from operator: \s* then optional \\*["'] then value.
    let j = opEnd;
    while (j < n && isSpace(text.charCodeAt(j), text, j)) j += 1;
    const qStart = j;
    while (j < n && text.charCodeAt(j) === 92) j += 1;
    const slashes = j - qStart;
    // A quote opens a value only when something is directly inside it. In
    // `grep "token=" .env.example` the quote comes right after `=` and the next
    // character is a space, so that quote closes the shell word -- reading it as
    // an opening quote swallowed `.env.example && rm -rf build && echo "done"`,
    // and hiding an `rm -rf` is worse than the gap being fixed. A shell
    // separator (`;`, `&`, `|`, `)`, `<`, `>`) after the quote means the same.
    const opensValue = quoteOpensValue(text, j, n);
    const openQuote = opensValue ? text.charCodeAt(j) : 0;
    if (openQuote) j += 1;
    else j = qStart;

    const valStart = j;
    if (valStart + 9 <= n && text.slice(valStart, valStart + 9).toLowerCase() === '[redacted') {
      scanFloor = opEnd;
      pos = opEnd;
      continue;
    }
    const valEnd = findValueEnd(text, valStart, openQuote, slashes, n);
    if (valEnd - valStart < 8) {
      scanFloor = opEnd;
      pos = opEnd;
      continue;
    }

    const value = text.slice(valStart, valEnd);
    let nameStart = prefixStart;
    while (nameStart > scanFloor && (isAlnum(text.charCodeAt(nameStart - 1)) || isSep(text.charCodeAt(nameStart - 1)))) nameStart -= 1;
    // The whole identifier, so `--token` and `API_TOKEN` both read as a name
    // that can only mean a credential. Those get the loose test for the same
    // reason as in redactSpacedFlags: `--token S3cr3tP4ssw0rd` is 14 characters
    // at 3.38 bits and the default test would have let it through.
    const nameOnly = text.slice(nameStart, identEnd).replace(/^[-_]+|[_.-]/g, '');
    // A nested blob -- `token= client_secret:="..."` -- is not one value, so the
    // flag rule keeps the strict test on it and stays readable. This gates the
    // flag rule only: main applies the loose test to every pass/pwd/_PW name
    // whatever the value holds, and a value with a `:` in it is still a
    // password -- `DB_PASSWORD=Summer:2024x` is one word to a person.
    // The `passwordish` expression main has, kept exactly as it was: it also
    // catches the `_PW` and `-pw` names (`DB_PW`, `SMTP_PW`, `pw`), which the
    // plain `pass|pwd` test above misses.
    const isFlag = text.charCodeAt(nameStart) === 45; // '-'
    const passwordish = /pass|pwd|(?:^|[_.-])pw$/i.test(text.slice(prefixStart, identEnd));
    // `flat` gates the flag rule alone. Main gives every pass/pwd/_PW name the
    // loose test whatever the value holds, so `DB_PASSWORD=Summer:2024x` is
    // masked there; letting `flat` gate both rules exported it in the clear.
    const flat = !/[=:"']/.test(value);
    // A bare identifier that can only name a credential gets the loose test too:
    // the value is a secret by position, and a provider-issued key is often
    // under 16 characters (`abc123xyz789` is 12 at 3.58 bits). `MAX_TOKENS` is
    // not a credential and stays strict.
    // A value that is a property read or a bare identifier is code, not a
    // literal: `config.apiKey`, `options.secretKey`, `response.secret`. A
    // A credential written into a command carries digits: `abc123xyz789`,
    // `hunter2hunter2`, `sk-proj-abc123DEF456`. Source code that reads a
    // variable or calls a function does not: `clientSecret`, `privateKey`,
    // `userApiKey`, `config?.apiKey`, `generateSecret()`. So the loose test
    // needs a digit in the value, which covers every provider key that leaks
    // without touching a single line of source.
    const codeValue = !/[0-9]/.test(value);
    const bareName = text.slice(nameStart, identEnd).replace(/^[-_]+/, '');
    const credentialName = !isFlag && flat && !codeValue
      && (CREDENTIAL_NAME_UPPER.test(bareName) || CREDENTIAL_NAME.test(bareName));
    const loose = passwordish || credentialName || (isFlag && flat && CREDENTIAL_ONLY_FLAG.test(nameOnly));
    const secret = hexSecretUnderName(text.slice(nameStart, identEnd), value) || (loose
      ? looksLikeSecretValue(value, { minLength: 8, minEntropy: 2.5 })
      : looksLikeSecretValue(value));
    if (secret) {
      bump('secret');
      out += text.slice(outCursor, valStart) + marker('secret');
      outCursor = valEnd;
    }
    scanFloor = valEnd;
    pos = valEnd;
  }
  return outCursor > 0 ? out + text.slice(outCursor) : text;
}

// A flag whose name ends in a secret word: `--token`, `--api-key`,
// `--client-secret`, `--db-password`. `--max-tokens`, `--token-limit` and
// `--password-file` end in something else and are left alone.
const SPACED_SECRET_FLAG = /(?:api|access|secret|private|auth)key$|secret$|token$|passwd$|password$|pwd$|^bearer$|^credential$|^credentials$/i;
// A flag name that cannot mean anything but a credential: `--token`,
// `--api-key`, `--client-secret`. A value under one of these is a secret by
// position, so it is judged by length alone -- a password a person chose has
// low entropy and is exactly what must not reach an export.
const CREDENTIAL_ONLY_FLAG = /^(?:token|secret|apikey|privatekey|secretkey|accesstoken|authtoken|refreshtoken|bearertoken|clientsecret|credential|credentials|password|passwd|pwd|bearer)$/i;

/**
 * The value of a secret-named flag written with a space: `vault login --token
 * VALUE`, `cli --api-key VALUE`, `tool --password VALUE`. The `=` form is an
 * assignment and was already masked; with a space the same value was stored
 * as typed. The value checks are the assignment rule's, so `--token 4096`,
 * `--token $GH_TOKEN` and `--password-stdin` stay readable. One forward pass:
 * a value run holds no space or quote, so no flag inside it is read twice.
 */
function redactSpacedFlags(text, bump) {
  const n = text.length;
  let out = '';
  let outCursor = 0;
  for (let i = 0; i < n; i += 1) {
    if (text.charCodeAt(i) !== 45) continue; // '-'
    // At the head of a word only: `a--token` is not a flag.
    if (i > 0) {
      const prev = text.charCodeAt(i - 1);
      if (!isSpace(prev, text, i - 1) && !isQuote(prev) && prev !== 96 && prev !== 40) continue;
    }
    const nameStart = text.charCodeAt(i + 1) === 45 ? i + 2 : i + 1;
    let nameEnd = nameStart;
    while (nameEnd < n && (isAlnum(text.charCodeAt(nameEnd)) || isSep(text.charCodeAt(nameEnd)))) nameEnd += 1;
    if (nameEnd === nameStart) continue;
    i = nameEnd - 1;
    // Spaces or tabs only: a newline ends the command.
    let j = nameEnd;
    while (j < n && (text.charCodeAt(j) === 32 || text.charCodeAt(j) === 9)) j += 1;
    if (j === nameEnd || j >= n) continue;
    const rawName = text.slice(nameStart, nameEnd).toLowerCase();
    if (rawName.startsWith('no-') || rawName === 'tls-secret') continue;
    const name = rawName.replace(/[_.-]/g, '');
    if (!SPACED_SECRET_FLAG.test(name)) continue;
    // An optional quote, JSON-escaped or not, then the value.
    const qStart = j;
    while (j < n && text.charCodeAt(j) === 92) j += 1;
    const slashes = j - qStart;
    const opensValue = quoteOpensValue(text, j, n);
    const openQuote = opensValue ? text.charCodeAt(j) : 0;
    const quoted = Boolean(openQuote);
    if (openQuote) j += 1;
    else j = qStart;
    const valStart = j;
    // Already masked: the marker's `]` would otherwise end the value early.
    if (text.slice(valStart, valStart + 9).toLowerCase() === '[redacted') continue;
    // Another flag, not a value: `psql --password --username postgres` uses
    // --password as a boolean. Same rule as FLAG_SECRET in src/report.mjs.
    if (text.charCodeAt(valStart) === 45) continue;
    let valEnd = findValueEnd(text, valStart, openQuote, slashes, n);
    if (!quoted) valEnd = trimTrailingShellSeparators(text, valStart, valEnd);
    const value = text.slice(valStart, valEnd);
    // A flag whose name says pass/pwd gets the loose test; so does one that can
    // only mean a credential (`--token`, `--api-key`, `--secret`). The default
    // -- 16 characters, 3.5 bits per character -- is for a name that merely
    // contains the word, and it let `--token S3cr3tP4ssw0rd` (14 characters,
    // 3.38) and `--secret hunter2hunter2` through in the clear.
    const nameOnly = text.slice(nameStart, nameEnd).replace(/[_.-]/g, '');
    const credentialName = /pass|pwd/i.test(name) || CREDENTIAL_ONLY_FLAG.test(nameOnly);
    const secret = hexSecretUnderName(text.slice(nameStart, nameEnd), value)
      || looksLikeSecretValue(value, credentialName ? { minLength: 8, minEntropy: 2.5 } : undefined);
    if (!secret) continue;
    bump('secret');
    out += text.slice(outCursor, valStart) + marker('secret');
    outCursor = valEnd;
    i = valEnd - 1;
  }
  return outCursor > 0 ? out + text.slice(outCursor) : text;
}

/**
 * Masks a password or token written out in URL userinfo (`scheme://user:pass@host`,
 * `scheme://:pass@host`, high-entropy `scheme://token@host`) and in `curl`/`wget`
 * `-u user:password` (`-u`, `--user`, `--proxy-user`, `--user=`). User names,
 * `$VAR` references, placeholders, already-masked values, and low-entropy
 * usernames like `git@` or `oauth2@` stay readable. Scanned linearly so long
 * runs without `@` or `:` cannot backtrack.
 */
/**
 * The index just past a run of backslashes that starts at `at`, and whether that
 * run escapes what follows.
 *
 * One backslash escapes the next character. An even run (`\\`) is a literal
 * backslash that escapes nothing, so the character after it is live. Reading a
 * run as "escaped" no matter how long it is made `\\"` look like a quoted
 * value's opening quote when the layer that produced it had already escaped the
 * backslash -- a shell wrapper (`bash -c "..."`) or a tool call whose
 * `arguments` are a JSON string of a JSON string. Both redactors then read a
 * value that was not there and left the secret in place.
 */
// The run end is memoised for the scan: `opensQuoteAt` is asked at every
// backslash in the line, and each answer is the same run of backslashes. Without
// the cache `'\\\\'.repeat(40000)` was quadratic -- every position rescanned
// the rest of the run.
let runCache = { text: null, start: 0, end: 0 };
function backslashRun(text, at, end) {
  // One run answers every position inside it: `opensQuoteAt` is asked at every
  // backslash in a line of them, and rescanning the rest of the run each time is
  // quadratic. The whole run is measured once against `text.length`, and the
  // caller's `end` only clips the answer.
  if (runCache.text === text && at >= runCache.start && at < runCache.end) {
    const stop = Math.min(runCache.end, end);
    return { next: stop, escapes: (stop - at) % 2 === 1 };
  }
  let k = at;
  while (k < text.length && text.charCodeAt(k) === 92) k += 1;
  runCache = { text, start: at, end: k };
  const stop = Math.min(k, end);
  return { next: stop, escapes: (stop - at) % 2 === 1 };
}

/** Whether `at` opens a quote, counting the escaping backslashes in front of it. */
function opensQuoteAt(text, at, end, isQuote) {
  if (at >= end) return 0;
  const c = text.charCodeAt(at);
  if (isQuote(c)) return 1;
  if (c !== 92) return 0;
  const run = backslashRun(text, at, end);
  // Either escaping is an opening quote as far as *reading a value* goes: `\"`
  // is an escaped quote, `\\"` is a literal backslash and then a live quote.
  // Both mean "the value starts at a quote", and the caller only wants to know
  // how many characters to step over to reach it. The length is returned, so a
  // two-backslash run reports 3 (`\\` then the quote).
  if (run.next >= end || !isQuote(text.charCodeAt(run.next))) return 0;
  return run.next - at + 1;
}


/** Whether the quote at `at` is the one that closes a value opened at `quote`. */
function closesQuoteAt(text, at, end, isQuote, quote) {
  if (at >= end) return false;
  const c = text.charCodeAt(at);
  if (quote ? c === quote : isQuote(c)) return true;
  if (c !== 92) return false;
  const run = backslashRun(text, at, end);
  if (!run.escapes || run.next >= end) return false;
  const next = text.charCodeAt(run.next);
  return quote ? next === quote : isQuote(next);
}

const DOCKER_USER_FLAG_RE = /(?:^|[|;&\n]\s*)(?:(?:sudo(?:\s+-\S{1,40}){0,8}|time|nohup|command|nice(?:\s+-n\s+\d{1,3})?|env(?:\s+\w{1,40}=\S{1,80}){0,8}|xargs|ssh)\s+)*(?:docker|podman|nerdctl|buildah)\s+(?:exec|run)\b[^|;&\n]*$/;

/** Whether `-u` at the end of `before` belongs to `docker`/`podman` `run`/`exec`
 * (UID:GID) rather than an inner `curl`/`wget`/`etcdctl` command. */
export function isContainerUserFlag(before) {
  const docker = DOCKER_USER_FLAG_RE.exec(before);
  return Boolean(docker)
    && !/(?:^|[\s"'`\/\\|;&])(?:curl|wget|etcdctl)(?:\.exe)?(?=\s|$)/.test(docker[0]);
}

function redactBasicAuth(text, bump) {
  if (!text.includes(':') && !text.includes('@')) return text;
  const n = text.length;
  const CODE_SPACE = (c) => c === 32 || c === 9 || c === 10 || c === 13;
  const CODE_AT = 64;
  const CODE_COLON = 58;
  const CODE_SLASH = 47;
  const CODE_BACKSLASH = 92;
  const CODE_LT = 60;
  const CODE_GT = 62;
  const CODE_DOLLAR = 36;
  const CODE_BRACKET = 91;
  const CODE_QUOTE = (c) => c === 34 || c === 39 || c === 96;
  const FLAGS = ['-u', '-U', '-E', '--user', '--proxy-user', '--cert', '--proxy-cert'];
  const CERT_FLAGS = new Set(['-E', '--cert', '--proxy-cert']);
  const CURL_CERT_PROGRAMS = /(?:^|[|;&("'`]\s*)(?:(?:sudo(?:\s+-\S{1,40}){0,8}|time|env(?:\s+\w{1,40}=\S{1,80}){0,8}|xargs(?:\s+-\S{1,40}){0,8}|nohup|command|exec|nice(?:\s+-n\s+\d{1,3})?)\s+){0,4}(?:[^\s"'`(;&|]{0,200}[\/\\])?curl(?:\.exe)?(?=["']?(?:\s|$))/;
  // curl and wget may be reached through an absolute path (`/usr/bin/curl`),
  // a `.exe` suffix or quotes, and through a short list of words that only wrap
  // a command (`time curl`, `env FOO=1 curl`, `xargs curl`, `nohup curl`,
  // `sudo -E curl`). Reading only a bare first word missed all of these and kept
  // the password readable. The path is bounded and takes no delimiter, so a long
  // run of quotes or brackets cannot backtrack (see the timing test); the
  // lookahead keeps a program whose name merely ends in curl out of it.
  const AUTH_PROGRAMS = /(?:^|[|;&("'`]\s*)(?:(?:sudo(?:\s+-\S{1,40}){0,8}|time|nohup|command|nice(?:\s+-n\s+\d{1,3})?|env(?:\s+\w{1,40}=\S{1,80}){0,8}|xargs|ssh)\s+(?:-\S{1,40}\s+)*(?:[\w.-]+(?:@[\w.-]+)?\s+)?|(?:exec(?:\s+(?:-a\s+\S{1,40}|(?!-a\s)-{1,2}[^\s]{1,40}))*\s+)|(?:docker|podman|nerdctl|buildah)\s+(?:exec|run|compose\s+run)\s+(?:-\S{1,40}\s+)*[\w.-]+\s+|\w{1,40}=\S{1,80}\s+){0,4}(?:[^\s"'`(;&|]{0,200}[\/\\])?(?:curl|wget|etcdctl)(?:\.exe)?(?=["']?(?:\s|$))/;
  // `-U` means `--user-agent` on `wget` (e.g. `wget -U MyApp:1.0`), so scope `-U` / `--proxy-user` to `curl`.
  const CURL_AUTH_PROGRAMS = /(?:^|[|;&("'`]\s*)(?:(?:sudo(?:\s+-\S{1,40}){0,8}|time|nohup|command|nice(?:\s+-n\s+\d{1,3})?|env(?:\s+\w{1,40}=\S{1,80}){0,8}|xargs|ssh)\s+(?:-\S{1,40}\s+)*(?:[\w.-]+(?:@[\w.-]+)?\s+)?|(?:exec(?:\s+(?:-a\s+\S{1,40}|(?!-a\s)-{1,2}[^\s]{1,40}))*\s+)|(?:docker|podman|nerdctl|buildah)\s+(?:exec|run|compose\s+run)\s+(?:-\S{1,40}\s+)*[\w.-]+\s+|\w{1,40}=\S{1,80}\s+){0,4}(?:[^\s"'`(;&|]{0,200}[\/\\])?curl(?:\.exe)?(?=["']?(?:\s|$))/;
  let out = '';
  let outCursor = 0;

const quoteStepAt = (text, at) => opensQuoteAt(text, at, text.length, CODE_QUOTE);
const isClosingQuoteAt = (text, at, quote) => closesQuoteAt(text, at, text.length, CODE_QUOTE, quote);

  const startOf = (start, end) => {
    if (start >= end) return -1;
    let k = start;
    while (k < end) {
      const step = quoteStepAt(text, k);
      if (!step) break;
      k += step;
    }
    if (k >= end || text.charCodeAt(k) === CODE_DOLLAR || text.charCodeAt(k) === CODE_BRACKET) return -1;
    return k;
  };
  // A password run ends at whitespace, a quote, or `@`, and never swallows an
  // already-masked value (`#api:[REDACTED:gitlab_token]@host`).
  const endOf = (start) => {
    let k = start;
    while (k < n) {
      const c = text.charCodeAt(k);
      if (CODE_SPACE(c) || isClosingQuoteAt(text, k, 0) || c === CODE_AT || c === CODE_BRACKET) break;
      k += 1;
    }
    return k;
  };
  const mask = (prefixEnd, passwordEnd, type) => {
    bump(type);
    out += text.slice(outCursor, prefixEnd) + marker(type);
    outCursor = passwordEnd;
  };

  for (let i = 0; i < n; i += 1) {
    const c = text.charCodeAt(i);

    // scheme://user:password@host, scheme://:password@host, or scheme://token@host.
    // Anchored at `://` after a valid scheme so arbitrary text cannot trigger it.
    if (c === CODE_COLON && text.charCodeAt(i + 1) === CODE_SLASH && text.charCodeAt(i + 2) === CODE_SLASH) {
      let schemeStart = i;
      while (schemeStart > outCursor && /[A-Za-z0-9+.-]/.test(text[schemeStart - 1])) schemeStart -= 1;
      const validScheme = schemeStart < i && /[A-Za-z]/.test(text[schemeStart]);
      if (!validScheme) { i += 2; continue; }
      let at = i + 3;
      let lastAt = -1;
      while (at < n) {
        const a = text.charCodeAt(at);
        if (CODE_SPACE(a) || CODE_QUOTE(a) || a === CODE_SLASH
          || a === CODE_BACKSLASH || a === CODE_LT || a === CODE_GT) break;
        if (lastAt >= 0 && '?#,;&|'.includes(text[at])) break;
        if (a === CODE_AT) lastAt = at;
        at += 1;
      }
      if (lastAt >= 0) at = lastAt;
      if (at >= n || text.charCodeAt(at) !== CODE_AT || at + 1 >= n || !/[A-Za-z0-9._[\]-]/.test(text[at + 1])) {
        i += 2;
        continue;
      }
      let colon = -1;
      for (let k = i + 3; k < at; k += 1) if (text.charCodeAt(k) === CODE_COLON) { colon = k; break; }
      const secretStart = colon >= 0 ? colon + 1 : i + 3;
      const secret = text.slice(secretStart, at);
      const shouldMask = Boolean(secret) && !MARKER.test(secret) && (
        colon >= 0
          ? (!REFERENCE.test(secret) && !PLACEHOLDER.test(secret))
          : looksLikeSecretValue(secret)
      );
      if (shouldMask) mask(secretStart, at, 'url_credentials');
      i = at;
      continue;
    }

    // curl -u/--user/--proxy-user user:password, at the start of a word (or opening quote).
    if (c !== 45 || (i > 0 && !CODE_SPACE(text.charCodeAt(i - 1)) && !CODE_QUOTE(text.charCodeAt(i - 1)))) continue; // '-'
    const flag = FLAGS.find((f) => {
      if (!text.startsWith(f, i)) return false;
      if (!f.startsWith('--')) return true;
      const next = text.charCodeAt(i + f.length);
      return next === 61 || CODE_SPACE(next) || CODE_QUOTE(next);
    });
    if (!flag) continue;
    // Only curl (and wget) take a password here. `docker run -u 1000:1000` and
    // `docker exec -u root:root` name a user and a group, not a password, and
    // the recorder would lose real evidence if those were masked.
    const commandStart = text.lastIndexOf('\n', i) + 1;
    const isCertFlag = CERT_FLAGS.has(flag);
    let checkStart = commandStart;
    if (isCertFlag) {
      let q = 0;
      for (let p = commandStart; p < i; p += 1) {
        const ch = text.charCodeAt(p);
        if (q === 0) {
          if (ch === 39 || ch === 34) q = ch;
          else if (ch === 92) p += 1;
          else if (ch === 124 || ch === 59 || ch === 38) checkStart = p + 1;
        } else if (ch === q) {
          q = 0;
        } else if (q === 34 && ch === 92) {
          p += 1;
        }
      }
    }
    const before = text.slice(commandStart, i);
    const programPattern = isCertFlag ? CURL_CERT_PROGRAMS : (flag === '-U' || flag === '--proxy-user') ? CURL_AUTH_PROGRAMS : AUTH_PROGRAMS;
    if (!programPattern.test(isCertFlag ? text.slice(checkStart, i).trimStart() : before)) continue;
    if ((flag === '-u' || flag === '--user') && isContainerUserFlag(before)) continue;
    let k = i + flag.length;
    while (k < n && (text.charCodeAt(k) === 32 || text.charCodeAt(k) === 9)) k += 1;
    if (text.charCodeAt(k) === 61) { k += 1; while (k < n && (text.charCodeAt(k) === 32 || text.charCodeAt(k) === 9)) k += 1; }
    const valueAt = k;
    while (k < n) {
      const step = quoteStepAt(text, k);
      if (!step) break;
      k += step;
    }
    const quoted = k > valueAt;
    let colon = -1;
    for (let j = k; j < n; j += 1) {
      const v = text.charCodeAt(j);
      if (CODE_SPACE(v) || isClosingQuoteAt(text, j, 0)) break;
      if (v === CODE_COLON) {
        if (isCertFlag && j === k + 1 && (text.charCodeAt(j + 1) === 47 || text.charCodeAt(j + 1) === 92)) continue;
        colon = j;
        break;
      }
    }
    if (colon < 0) continue;
    const start = startOf(colon + 1, n);
    let end = start < 0 ? -1 : endOf(start);
    if (end > start && !quoted) end = trimTrailingShellSeparators(text, start, end);
    if (end > start) mask(start, end, 'authorization');
  }
  return outCursor > 0 ? out + text.slice(outCursor) : text;
}

/** The programs whose short flags mean a secret, and the flags themselves.
 * A flag only counts for the program that owns it: `-a` is a password in
 * redis-cli and nothing in `ls -a`. */
const FLAG_SECRETS = [
  // docker & friends: `-p` is a password only for `login`.
  // A registry password may hold spaces and is usually quoted: `-p 'a b c'`.
  // Without `quoted` the value stopped at the first space and the rest of the
  // passphrase stayed in the text -- `docker login -p '[REDACTED] horse battery'`.
  { flag: '-p', programs: /^(?:docker|podman|nerdctl|buildah|helm|oras|skopeo|crane)$/, needs: /^login$/, quoted: true },
  { flag: '-p', programs: /^conan$/, needs: /^(?:user|remote)$/ },
  { flag: '-t', programs: /^doctl$/ },
  { flag: '--oauth2-bearer', programs: /^curl$/ },
  // mysql-family: the password is glued (`-pSECRET`); spaced, `-p` is a port.
  // Glued (`-pSECRET`) and often quoted: `-p'a b c'`. Without `quoted` the
  // value stopped at the first space.
  { flag: '-p', programs: /^(?:mysql|mysqldump|mysqladmin|mariadb|mariadb-dump)$/, glued: true, quoted: true },
  // mongosh and the MongoDB tools take the password glued, like mysql.
  { flag: '-p', programs: /^(?:mongosh|mongo|mongodump|mongorestore|mongostat|mongotop|mongoexport|mongoimport)$/, glued: true },
  // sshpass has no port flag: `-p SECRET` (its documented form) and `-pSECRET`.
  { flag: '-p', programs: /^sshpass$/ },
  { flag: '-P', programs: /^sqlcmd$/ },
  { flag: '-a', programs: /^redis-cli$/ },
  { flag: '--pass', programs: /^redis-cli$/ },
  { flag: '--account-key', programs: /^az$/ },
  { flag: '-t', programs: /^(?:vercel|flyctl)$/ },
  { flag: '-Dsonar.login', programs: /^sonar-scanner$/ },
  { flag: '-Dsonar.token', programs: /^sonar-scanner$/ },
  { flag: '-Dsonar.password', programs: /^sonar-scanner$/ },
  { flag: '-pass', programs: /^openssl$/, strip: /^(?:pass:)?/ },
  // `openssl enc -k PASSWORD` and the raw key `-K HEX`; exact, so `-keyform`,
  // `-kdf` and `-kfile` stay readable.
  { flag: '-k', programs: /^openssl$/, exact: true },
  { flag: '-K', programs: /^openssl$/, exact: true },
  // Java keystores. `-storepass:env NAME` / `:file` are references: exact skips them.
  ...['-storepass', '-keypass', '-srcstorepass', '-deststorepass', '-srckeypass', '-destkeypass', '-new']
    .map((flag) => ({ flag, programs: /^(?:keytool|jarsigner)$/, exact: true })),
  // Archives: `zip -P PASSWORD`, and 7-Zip's `-pPASSWORD`, which is glued only
  // (a bare `-p` makes 7z prompt).
  { flag: '-P', programs: /^(?:zip|unzip|zipcloak)$/, exact: true },
  { flag: '-p', programs: /^(?:7z|7za|7zr|7zz)$/, glued: true },
  // `az login -u NAME -p PASSWORD` (a service principal's secret, too).
  { flag: '-p', programs: /^az$/, needs: /^login$/, exact: true },
  // `twine upload -u __token__ -p pypi-…`.
  { flag: '-p', programs: /^twine$/, exact: true },
  // `gpg --passphrase VALUE` and OpenPGP's short `--passphrase`.
  // `--passphrase-file` is a path, so the flag has to end the word.
  { flag: '--passphrase', programs: /^(?:gpg|gpg2)$/, exact: true, quoted: true },
  // `ssh-keygen -N NEW_PASSPHRASE`: the passphrase of the key it writes. `""`
  // is "no passphrase" and stays readable, like a `$VAR` reference.
  { flag: '-N', programs: /^ssh-keygen$/, exact: true, quoted: true },
  // `curl --pass PASS` puts the certificate passphrase on its own operand.
  // `quoted: true` because the passphrase may hold spaces: without it
  // `--pass "correct horse battery"` kept `horse battery` readable.
  { flag: '--pass', programs: /^curl$/, exact: true, quoted: true },
  // `aws secretsmanager update-secret --secret-string PASS`. `file://…` and
  // `fileb://…` are AWS CLI file references, not secrets.
  { flag: '--secret-string', programs: /^aws$/, exact: true, reference: /^fileb?:\/\//i },
  { flag: '--secret-binary', programs: /^aws$/, exact: true, reference: /^fileb?:\/\//i },
  // `gh secret set NAME --body VALUE`; `secret` must be gh's subcommand, so an
  // issue titled "secret" keeps its `--body`.
  //
  // `gh secret set NAME --body VALUE`. The subcommand test keeps
  // `gh issue create --body "the secret is safe"` readable, and `adjacent`
  // keeps `gh issue create --label secret --body release-notes-draft` readable
  // too -- without it, `secret` anywhere in the command armed `--body`.
  //
  // gh takes its global flags before the subcommand, and the common form names
  // the repo that way, so `-R`/`--repo` and their value are skipped first:
  //   gh -R owner/repo secret set NAME --body VALUE
  { flag: '--body', programs: /^gh$/, needs: /^(?:secret|variable)$/, adjacent: true, skippable: true, exact: true },
  { flag: '-b', programs: /^gh$/, needs: /^(?:secret|variable)$/, adjacent: true, skippable: true, exact: true },
  // Samba: `-U user%password`; the user stays, the part after `%` is masked.
  { flag: '-U', programs: /^(?:smbclient|rpcclient|smbcacls|smbget)$/, after: '%' },
  { flag: '--user', programs: /^(?:smbclient|rpcclient|smbcacls|smbget)$/, after: '%' },
  // Login CLIs: `cf login -p PASSWORD`, `oc login -u NAME -p PASSWORD`, `ibmcloud login -u NAME -p PASSWORD`.
  { flag: '-p', programs: /^(?:cf|oc|ibmcloud)$/, needs: /^login$/, exact: true },
  // CI/deploy CLI auth flags: `codecov -t TOKEN`, `netlify login --auth TOKEN`,
  // `coveralls -t TOKEN`, `gem push --key KEY`, `fastlane --git_basic_authorization TOKEN`.
  { flag: '-t', programs: /^(?:codecov|coveralls)$/i, exact: true },
  { flag: '--auth', programs: /^netlify$/i, exact: true },
  { flag: '--key', programs: /^gem$/i, exact: true },
  { flag: '-k', programs: /^gem$/i, exact: true },
  { flag: '--git_basic_authorization', programs: /^fastlane$/i, exact: true },
  // `ssh-keygen -P OLD_PASSPHRASE` (an empty `-N ""` is too short to mask).
  { flag: '-P', programs: /^ssh-keygen$/, exact: true },
  // OpenLDAP clients bind with `-w PASSWORD`; ldappasswd also takes the old (`-a`) and new (`-s`) one.
  { flag: '-w', programs: /^ldap(?:search|modify|add|delete|passwd|whoami|compare|modrdn|exop|url)$/, exact: true },
  { flag: '-a', programs: /^ldappasswd$/, exact: true },
  { flag: '-s', programs: /^ldappasswd$/, exact: true },
  // `psexec \\\\host -u NAME -p PASSWORD`, `mongosh -u NAME -p PASSWORD`, `ncftp -p PASSWORD`.
  { flag: '-p', programs: /^(?:psexec|psexec64|psexec\.exe|psexec64\.exe|mongosh|mongo|ncftp|ncftpget|ncftpput)$/i, exact: true },
  // Mosquitto's MQTT clients: `-P PASSWORD`.
  { flag: '-P', programs: /^mosquitto_(?:pub|sub|rr)$/, exact: true },
  // PuTTY's command-line tools: `plink -pw PASSWORD`, `pscp`, `psftp`.
  { flag: '-pw', programs: /^(?:plink|pscp|psftp)(?:\.exe)?$/i, exact: true },
  // `lftp -u NAME,PASSWORD`: the user stays, the part after `,` is masked.
  { flag: '-u', programs: /^lftp$/, after: ',', exact: true },
  // httpie and ApacheBench take `user:password` as one operand; the user stays.
  // httpie takes `user:password` or a bare token. With no `:` the operand is
  // the credential on its own (`http -A bearer -a SECRET`), so it is masked when
  // it looks generated; a plain artifact name stays readable.
  { flag: '-a', programs: /^https?$/, after: ':', orSecret: true },
  { flag: '--auth', programs: /^https?$/, after: ':', orSecret: true },
  { flag: '-A', programs: /^ab$/, after: ':' },
  // The secret is the value of a named header, not the argument after `-H`.
  { flag: '-H', programs: /^curl$/, header: /^cookie\s*:\s*/i },
  { flag: '--header', programs: /^curl$/, header: /^cookie\s*:\s*/i },
];

/** Strips what a tool call's JSON wrapper leaves in front of a word, so
 * `{"command":"docker` is seen as `docker`. */
const bareWord = (word) => String(word ?? '').replace(/^[^A-Za-z0-9_./-]+/u, '').replace(/["'`]+$/u, '');
const programOf = (word) => {
  const bare = bareWord(word);
  return bare.includes('/') ? bare.slice(bare.lastIndexOf('/') + 1) : bare;
};

/**
 * Secrets behind a named flag of the program that means it, where the generic
 * assignment rule does not reach: `docker login -p`, `mysql -pSECRET`,
 * `redis-cli -a`, `az --account-key`, `openssl -pass pass:`, keystore,
 * archive and `smbclient -U user%password` passwords, and the value of a
 * `Cookie:` header on curl. Scanned linearly; a value is masked, never a flag.
 */
// `curl -b "…"` / `--cookie "…"`: the value holds `;`, `&`, `|` and may be split
// from the flag by a `\` continuation, so the flag scan below -- which ends a
// command at those bytes, as it must for every other rule, and which main's
// behaviour depends on -- never reaches it. This one pass finds the curl
// command with its quotes and continuations intact and masks only the cookie
// value, bare or JSON-escaped. It runs before the scan so every other rule
// keeps its behaviour; anything already masked is skipped, so nothing is
// counted twice.
const CURL_COOKIE_COMMAND = /(\bcurl(?:\.exe)?\b(?:\\[\s\S]|"[^"\r\n]*"|'[^'\r\n]*'|[^\\\r\n;&|"'])*?(?<![\w-])(?:-b|--cookie)\s*=?\s*)(?:\\"([^"\r\n]{6,})\\"|"([^"\r\n]{6,})"|'([^'\r\n]{6,})'|([^\s"'&]*=[^\s"'&]{1,200}))/gd;

function redactCurlCookies(text, bump) {
  if (!text.includes('curl')) return text;
  const out = [];
  let last = 0;
  CURL_COOKIE_COMMAND.lastIndex = 0;
  for (let m; (m = CURL_COOKIE_COMMAND.exec(text)) !== null;) {
    if (m[0].length === 0) { CURL_COOKIE_COMMAND.lastIndex += 1; continue; }
    const group = m[2] !== undefined ? 2 : m[3] !== undefined ? 3 : m[4] !== undefined ? 4 : 5;
    const value = m[group];
    // A file (`-b cookies.txt`), a jar path and a `$VAR` are not the cookie.
    if (!/[^=\s;]=[^=\s;]/.test(value)) continue;
    if (/^\$|^\[REDACTED|\.txt$|\.jar$/.test(value)) continue;
    // The group's own span says exactly where the value is; the quotes around
    // it (bare or JSON-escaped) are outside that span and stay verbatim, so a
    // `?a=b` or `&& rm -rf` after the closing quote is untouched.
    const [from, to] = m.indices[group];
    out.push(text.slice(last, from), marker('secret'));
    last = to;
    bump('secret');
  }
  if (!out.length) return text;
  out.push(text.slice(last));
  return out.join('');
}

function redactFlagSecrets(text, bump, replacement = marker('secret')) {
  const n = text.length;
  const CODE_SPACE = (c) => c === 32 || c === 9 || c === 10 || c === 13;
  const CODE_QUOTE = (c) => c === 34 || c === 39 || c === 96;
  const found = [];

  // What the command being read has said so far, kept per table entry: where
  // its program first appeared, and whether its subcommand follows it. Nothing
  // accumulates per word, so a long line stays one linear pass and a flag is a
  // table lookup: `docker login -p X && mkdir -p build` still resets here, so
  // the second `-p` cannot look like a password.
  const state = FLAG_SECRETS.map(() => ({ at: -1, needsSeen: false, skipped: 0, skipNext: false }));
  let wordIndex = 0;
  let wordStart = -1;

  // The rows a word names as their program, remembered per word: a long line
  // repeats the same few words, and each is tested against the table once.
  const rowsByWord = new Map();
  const rowsFor = (word) => {
    let rows = rowsByWord.get(word);
    if (!rows) {
      rows = [];
      for (let r = 0; r < FLAG_SECRETS.length; r += 1) if (FLAG_SECRETS[r].programs.test(word)) rows.push(r);
      if (rowsByWord.size < 4096) rowsByWord.set(word, rows);
    }
    return rows;
  };
  // The rows whose program this command has named, so only they are reset.
  const named = [];
  // An `adjacent` rule's subcommand test has to sit right after the program, but
  // gh is allowed to name its repo first (`gh -R owner/repo secret set …`). The
  // global flags and their value are counted so the test still lands on
  // `secret` instead of on `owner/repo`.
  // `-R owner/repo` and the glued `--repo=owner/repo` are both gh's global form.
  const GH_GLOBAL_VALUE = /^(?:-R|--repo)(?:=|$)/;
  const note = (word, raw = word) => {
    if (word) {
      for (const r of named) {
        const rule = FLAG_SECRETS[r];
        const seen = state[r];
        // `-R`/`--repo` and the value after them are gh's own global flags: the
        // subcommand comes after, so neither of them is the subcommand test the
        // rule wants.
        // gh's own global flags are not the subcommand, and neither is the value
        // they name. Each is counted so the adjacency test still lands on the
        // first real subcommand word: `gh -R owner/repo secret set …`.
        if (rule.needs && rule.skippable) {
          if (seen.skipNext) { seen.skipNext = false; seen.skipped += 1; continue; }
          if (GH_GLOBAL_VALUE.test(raw)) {
            // A glued `--repo=x` is one word but stands for two; a bare `-R` is
            // one word and its value is the next.
            seen.skipped += 1;
            seen.skipNext = !raw.includes('=');
            continue;
          }
        }
        // The subcommand test only looks at the first word after the program
        // (and any global flags it skipped). Once that word has been seen and
        // was not `secret`, the rule stays off -- `gh issue create --label
        // secret --body …` must not arm `--body`.
        // Only an `adjacent` rule pins its subcommand to the first word after the
        // program; the rest (`helm registry login`, `docker compose run login`)
        // match it wherever it appears.
        const reachable = rule.adjacent
          ? wordIndex === seen.at + 1 + seen.skipped
          : true;
        if (rule.needs && !seen.needsSeen && reachable && rule.needs.test(word)) seen.needsSeen = true;
      }
      for (const r of rowsFor(word)) {
        if (state[r].at < 0) { state[r].at = wordIndex; named.push(r); }
      }
    }
    wordIndex += 1;
  };
  const flushWord = (at) => {
    if (wordStart >= 0) {
      const raw = text.slice(wordStart, at);
      note(programOf(raw), raw);
      wordStart = -1;
    }
  };
  const newCommand = () => {
    for (const r of named) { state[r].at = -1; state[r].needsSeen = false; state[r].skipped = 0; state[r].skipNext = false; }
    named.length = 0;
    wordIndex = 0;
  };

  for (let i = 0; i < n; i += 1) {
    const c = text.charCodeAt(i);

    // `&&`, `||`, `;`, `|` and a lone `&` begin a new command, and a newline a
    // new line: neither inherits the program named before it.
    if (c === 59 || c === 124 || c === 38 || c === 10 || c === 13) {
      flushWord(i);
      if (c === 38 && text.charCodeAt(i + 1) === 38) i += 1;
      newCommand();
      continue;
    }
    // A quote ends a word, so a JSON-wrapped command reads like a bare one.
    if (CODE_SPACE(c) || CODE_QUOTE(c) || c === 58 || c === 44 || c === 123 || c === 125) {
      flushWord(i);
      continue;
    }
    if (c === 92 && opensQuoteAt(text, i, n, CODE_QUOTE)) {
      flushWord(i);
      i += opensQuoteAt(text, i, n, CODE_QUOTE) - 1;
      continue;
    }
    // '-' at the head of a word is a flag; inside one it is part of the name.
    if (c !== 45 || wordStart >= 0) {
      if (wordStart < 0) wordStart = i;
      continue;
    }

    let masked = false;
    for (let r = 0; r < FLAG_SECRETS.length && !masked; r += 1) {
      // Only rows whose program this command named; the cheap test first.
      const seen = state[r];
      if (seen.at < 0) continue;
      const rule = FLAG_SECRETS[r];
      if (!text.startsWith(rule.flag, i) || text.startsWith(`${rule.flag}-`, i)) continue;
      // `docker login`: `-p` is a password only for this subcommand.
      if (rule.needs && !seen.needsSeen) continue;

      let valueStart = i + rule.flag.length;
      // An exact flag is the whole word: `-k` is not the start of `-keyform`.
      if (rule.exact && valueStart < n) {
        const next = text.charCodeAt(valueStart);
        if (!(CODE_SPACE(next) || CODE_QUOTE(next) || opensQuoteAt(text, valueStart, n, CODE_QUOTE) || next === 61)) continue;
      }
      if (text.charAt(valueStart) === '=') valueStart += 1;
      // A value that starts with a space is spaced; anything else is glued. A
      // quote -- escaped or not -- is not a space, so a quoted value is glued:
      // `-p'a b c'` is the glued form and `-p 'a b c'` the spaced one. Treating
      // the quote as "not glued" made the glued rows skip the whole flag, and
      // asking `opensQuoteAt` here made `-p \\"x\\"` look spaced while
      // `valueStart` still sat on the backslash, which is how the value came out
      // one character long.
      const glued = valueStart < n && !CODE_SPACE(text.charCodeAt(valueStart));
      // mysql takes the password glued; the spaced form is a port.
      if (rule.glued && !glued) continue;
      if (!glued) while (valueStart < n && (text.charCodeAt(valueStart) === 32 || text.charCodeAt(valueStart) === 9)) valueStart += 1;
      // `-p'a b c'`: the value is glued to the flag and quoted. `glued` is true
      // because the quote is not a space, so the space-skip above does not run
      // and the quote is stepped over here, before the value is read.
      if (valueStart >= n) continue;

      // A header's secret is the value after `Cookie:`, up to the closing quote.
      if (rule.header) {
        // Remember the opening quote: a cookie string holds spaces and
        // semicolons, so only its closing quote (or the line end) ends it.
        let openQuote = 0;
        const hq = text.charCodeAt(valueStart);
        const hstep = opensQuoteAt(text, valueStart, n, CODE_QUOTE);
        if (CODE_QUOTE(hq)) { openQuote = hq; valueStart += 1; }
        else if (hstep) { openQuote = text.charCodeAt(valueStart + hstep - 1); valueStart += hstep; }
        const header = rule.header.exec(text.slice(valueStart, valueStart + 32));
        if (!header) continue;
        valueStart += header[0].length;
        // Already masked by the cookie rule: masking again would count it twice.
        if (text.startsWith('[REDACTED', valueStart)) continue;
        let valueEnd = valueStart;
        while (valueEnd < n) {
          const hc = text.charCodeAt(valueEnd);
          const atClose = closesQuoteAt(text, valueEnd, n, CODE_QUOTE, openQuote);
          if (openQuote ? (hc === openQuote || atClose) : (CODE_SPACE(hc) || CODE_QUOTE(hc) || atClose)) break;
          if (hc === 10 || hc === 13) break;
          valueEnd += 1;
        }
        if (valueEnd - valueStart < 8) continue;
        found.push([valueStart, valueEnd]);
        i = valueEnd - 1;
        masked = true;
        continue;
      }

      if (rule.strip) {
        const strip = rule.strip.exec(text.slice(valueStart, valueStart + 8));
        if (strip) valueStart += strip[0].length;
      }
      // A `quoted` rule reads to the closing quote, because its value may hold
      // spaces: stopping at the first space left the rest of
      // `--passphrase="correct horse battery"` in the text.
      let quote = 0;
      let vSlashes = 0;
      const vq = text.charCodeAt(valueStart);
      const vstep = opensQuoteAt(text, valueStart, n, CODE_QUOTE);
      if (CODE_QUOTE(vq)) { quote = vq; valueStart += 1; }
      // `main` reads the quote through `opensQuoteAt`, which handles a run of
      // backslashes at any depth (#745). Keep that: an even run is a literal
      // backslash, so the quote after it is live and the value starts there.
      else if (vstep) { quote = text.charCodeAt(valueStart + vstep - 1); vSlashes = vstep - 1; valueStart += vstep; }
      let valueEnd = valueStart;
      while (valueEnd < n) {
        const vc = text.charCodeAt(valueEnd);
        if (quote) {
          if (vSlashes === 0) {
            if (vc === quote || vc === 10 || vc === 13) break;
            if (vc === 92) {
              if (valueEnd + 1 < n) { valueEnd += 2; continue; }
              break;
            }
          } else {
            if (vc === 10 || vc === 13) break;
            if (vc === 92) {
              const res = scanQuotedBackslashRun(text, valueEnd, n, vSlashes, quote);
              if (res.action === 'close' || res.action === 'break') break;
              valueEnd += res.step;
              continue;
            }
          }
          if (!(rule.quoted || rule.glued) && (CODE_SPACE(vc) || CODE_QUOTE(vc))) break;
        } else {
          const atClose = closesQuoteAt(text, valueEnd, n, CODE_QUOTE, quote);
          if (CODE_SPACE(vc) || CODE_QUOTE(vc) || atClose) break;
        }
        valueEnd += 1;
      }
      if (!quote) valueEnd = trimTrailingShellSeparators(text, valueStart, valueEnd);
      // `user%password`: only what follows the separator is the secret.
      if (rule.after) {
        // Searched inside this value only, so the scan stays linear.
        const sep = text.slice(valueStart, valueEnd).indexOf(rule.after);
        if (sep < 0) {
          // `http -a <token>` with no `user:` prefix: the operand is the whole
          // credential. Only masked when it looks generated, so an artifact name
          // like `http -a login POST …` stays readable.
          if (!rule.orSecret || !looksLikeSecretValue(text.slice(valueStart, valueEnd), { minLength: 12, minEntropy: 3 })) continue;
        } else {
          valueStart += sep + 1;
        }
      }
      if (valueEnd - valueStart < 6) continue;
      const value = text.slice(valueStart, valueEnd);
      // A reference is not the secret -- `"$GPG_PASS"` is a reference too --
      // and masking twice would nest markers. A rule that knows its own
      // reference form (`aws --secret-string file://…`) says so with `reference`.
      if (value[0] === '$' || value.startsWith('$') || value.startsWith('[REDACTED')) continue;
      if (rule.reference && rule.reference.test(value)) continue;
      found.push([valueStart, valueEnd]);
      i = valueEnd - 1;
      masked = true;
    }
    if (!masked) wordStart = i;
  }

  if (!found.length) return text;
  let out = '';
  let outCursor = 0;
  for (const [start, end] of found) {
    bump('secret');
    out += text.slice(outCursor, start) + replacement;
    outCursor = end;
  }
  return out + text.slice(outCursor);
}

/** Key names whose value is a credential, per program. */
const NPM_SECRET_KEY = /(?:_authtoken|_auth|_password|npmauthtoken|npmauthident)$/i;
const AWS_SECRET_KEY = /(?:^|\.)aws_(?:secret_access_key|session_token)$/i;
const GIT_SECRET_KEY = /\.[a-z0-9-]*(?:token|password|passwd|secret|smtppass|apikey)$/i;
const RCLONE_SECRET_KEY = /^(?:pass|password|token|secret_access_key|client_secret|key|account_key|sas_url|session_token|bearer_token|api_key)$/i;
// Flags that write a secret into a cloud secret store, where the flag's name
// says "value", not "password": `az keyvault secret set --value`,
// `aws ssm put-parameter --value`, `aws secretsmanager create-secret
// --secret-string`. The subcommand is what makes the value a secret, so a read
// (`get-parameter`, `secret show`, `--with-decryption`) stays readable.
const WRITES_SECRET_VALUE = /\b(?:keyvault\s+secret\s+set|ssm\s+put-parameter|secretsmanager\s+(?:create|put)-secret)\b/;
const SECRET_VALUE_FLAG = /(?<=(?:^|[\s(])(?:--value|--secret-string)(?:=|\s)\s*(?:\\?["'])?)(?!\[REDACTED:|\$|@|fileb?:\/\/)(?:(?<=\\")(?:[^"\\\r\n]|\\(?!")){6,}(?=\\")|(?:[^\s"'&\\]|\\(?!")){6,})/g;

/**
 * Where a command's positional words hold a secret. Each handler gets the
 * positional words after the program (flags left out) and its flags, and
 * returns the indexes of the words to mask.
 */
const POSITIONAL_SECRETS = [
  // `npm config set //registry.npmjs.org/:_authToken VALUE`, `npm set …`,
  // `yarn config set npmAuthToken VALUE`. Legacy npm tokens are UUIDs, so the
  // key, not the value's shape, decides.
  { programs: /^(?:npm|pnpm|yarn)$/, takesValue: /^(?:-C|--prefix|--userconfig|--globalconfig|--registry|--dir|--cwd|--location|--workspace|-w|--filter|--cache)$/, find: (w) => {
    const k = w[0] === 'config' && w[1] === 'set' ? 2 : w[0] === 'set' ? 1 : -1;
    return k > 0 && NPM_SECRET_KEY.test(w[k] ?? '') ? [k + 1] : [];
  } },
  // `aws configure set aws_secret_access_key VALUE` (also `profile.x.aws_…`).
  { programs: /^aws$/, takesValue: /^(?:--profile|--region|--output|--endpoint-url|--query|--ca-bundle|--color|--cli-read-timeout|--cli-connect-timeout|--cli-binary-format)$/, find: (w) => (w[0] === 'configure' && w[1] === 'set' && AWS_SECRET_KEY.test(w[2] ?? '') ? [3] : []) },
  // `git config [--global] github.token VALUE`, and git 2.46's `git config set`.
  // Global options before the subcommand take a value too: `git -C /repo`, `-c k=v`.
  { programs: /^git$/, takesValue: /^(?:-C|-c|--git-dir|--work-tree|--namespace|--config-env|-f|--file|--blob|--type|--default|--comment|--value)$/, find: (w) => {
    if (w[0] !== 'config') return [];
    const k = w[1] === 'set' ? 2 : 1;
    return GIT_SECRET_KEY.test(w[k] ?? '') ? [k + 1] : [];
  } },
  // `rclone config create NAME TYPE key value …` / `config update NAME key value …`.
  { programs: /^rclone$/, takesValue: /^(?:--config|--log-file|--log-level|--cache-dir)$/, find: (w) => {
    if (w[0] === 'obscure') return [1];
    const first = w[0] !== 'config' ? -1 : w[1] === 'create' ? 4 : w[1] === 'update' ? 3 : -1;
    const hits = [];
    if (first > 0) for (let k = first; k + 1 < w.length; k += 2) if (RCLONE_SECRET_KEY.test(w[k])) hits.push(k + 1);
    return hits;
  } },
  // `htpasswd -b[c] FILE USER PASSWORD`, `htpasswd -nb USER PASSWORD`: with
  // -b the password is the last operand. `-B` is bcrypt and takes none, so a
  // run that holds `B` but no lowercase `b` (`-c -B`) is not this shape --
  // `-Bbn` and `-bcB` do hold `b` and do take one. `-C cost` / `-r rounds`
  // take a value.
  { programs: /^htpasswd$/, takesValue: /^-[A-Za-z]*[Cr]$/, find: (w, flags) => {
    const short = flags.filter((f) => /^-[A-Za-z]+$/.test(f)).join('');
    if (!short.includes('b')) return [];
    return [short.includes('n') ? 1 : 2];
  } },
  // `cf auth NAME PASSWORD`.
  { programs: /^cf$/, takesValue: /^--origin$/, find: (w) => (w[0] === 'auth' ? [2] : []) },
  // `rabbitmqctl add_user NAME PASSWORD`, `change_password NAME PASSWORD`.
  { programs: /^rabbitmqctl$/, takesValue: /^(?:-n|--node|-t|--timeout|--vhost|-p)$/, find: (w) => (/^(?:add_user|change_password)$/.test(w[0] ?? '') ? [2] : []) },
  // `ansible-vault encrypt_string SECRET --name VAR`.
  { programs: /^ansible-vault$/, takesValue: /^(?:--vault-id|--encrypt-vault-id|--vault-password-file|--vault-pass-file|--new-vault-password-file|--new-vault-pass-file|--output|--name|-n|--stdin-name)$/, find: (w) => (w[0] === 'encrypt_string' && w[1] && !w[1].startsWith('$') ? [1] : []) },
  // `vault login TOKEN` (positional root/service/batch token; `-` reads stdin, `key=val` is handled by NAMED_SECRET).
  { programs: /^vault$/, takesValue: /^(?:-address|-ca-cert|-ca-path|-client-cert|-client-key|-tls-server-name|-format|-method|-path|-ns|-namespace|-output-curl-string)$/, find: (w) => (w[0] === 'login' && w[1] && !w[1].includes('=') && w[1] !== '-' && !w[1].startsWith('$') ? [1] : []) },
  // `cargo login TOKEN`.
  { programs: /^cargo$/, takesValue: /^(?:--registry|--config|-C|-Z)$/, find: (w) => (w[0] === 'login' && w[1] && !w[1].startsWith('$') ? [1] : []) },
  // `poetry config http-basic.<repo> USERNAME PASSWORD`.
  { programs: /^poetry$/, takesValue: /^(?:-C|--directory)$/, find: (w) => (w[0] === 'config' && /^http-basic\.[^.\s]+/.test(w[1] ?? '') && w[3] && !w[3].startsWith('$') ? [3] : []) },
  // `composer config [--global|-g] http-basic.<host> USERNAME PASSWORD` and `bearer.<host> TOKEN`.
  { programs: /^composer(?:\.phar)?$/i, takesValue: /^(?:-d|--working-dir|-f|--file)$/, find: (w) => {
    if (w[0] !== 'config') return [];
    if (/^http-basic\.[^.\s]+/.test(w[1] ?? '') && w[3] && !w[3].startsWith('$')) return [3];
    if (/^bearer\.[^.\s]+/.test(w[1] ?? '') && w[2] && !w[2].startsWith('$')) return [2];
    return [];
  } },
  // `nuget setApiKey API_KEY`.
  { programs: /^nuget(?:\.exe)?$/i, takesValue: /^(?:-Source|-ConfigFile|-Verbosity)$/i, find: (w) => (/^setapikey$/i.test(w[0] ?? '') && w[1] && !w[1].startsWith('$') ? [1] : []) },
  // `snyk auth API_TOKEN`.
  { programs: /^snyk$/i, takesValue: /^(?:--auth-type|--org|--project-name|--file)$/i, find: (w) => (w[0] === 'auth' && w[1] && !w[1].startsWith('$') ? [1] : []) },
  // Backblaze B2: `b2 authorize-account KEY_ID APPLICATION_KEY` and `b2 account authorize KEY_ID APPLICATION_KEY`.
  { programs: /^b2$/i, takesValue: /^(?:--profile|--environment)$/i, find: (w) => {
    if (w[0] === 'authorize-account' && w[2] && !w[2].startsWith('$')) return [2];
    if (w[0] === 'account' && w[1] === 'authorize' && w[3] && !w[3].startsWith('$')) return [3];
    return [];
  } },
  // `ngrok authtoken TOKEN` and `ngrok config add-authtoken TOKEN`.
  { programs: /^ngrok$/, takesValue: /^(?:--config|--log|--log-format|--region)$/, find: (w) => {
    if (w[0] === 'authtoken' && w[1] && !w[1].startsWith('$')) return [1];
    if (w[0] === 'config' && w[1] === 'add-authtoken' && w[2] && !w[2].startsWith('$')) return [2];
    return [];
  } },
  // `doppler configure set token TOKEN` and `circleci token TOKEN`.
  { programs: /^doppler$/i, takesValue: /^(?:-p|--project|-c|--config|--scope)$/, find: (w) => (w[0] === 'configure' && w[1] === 'set' && w[2] === 'token' && w[3] && !w[3].startsWith('$') ? [3] : []) },
  { programs: /^circleci$/i, takesValue: /^(?:--host|--token)$/, find: (w) => (w[0] === 'token' && w[1] && !w[1].startsWith('$') ? [1] : []) },
  // `pulumi config set --secret KEY VALUE` or `pulumi config set KEY VALUE --secret`.
  { programs: /^pulumi$/i, takesValue: /^(?:-s|--stack|-C|--cwd|--config-file)$/, find: (w, flags) => (w[0] === 'config' && w[1] === 'set' && flags.includes('--secret') && w[3] && !w[3].startsWith('$') ? [3] : []) },
  // `redis-cli AUTH PASSWORD`, ACL `redis-cli AUTH USERNAME PASSWORD`, and
  // `redis-cli CONFIG SET requirepass|masterauth PASSWORD`.
  { programs: /^redis-cli$/, takesValue: /^(?:-h|-p|-s|-a|-n|-r|-i|-u|-d|-D|--user|--pass|--tls-ca-cert|--tls-cert|--tls-key|--cacertdir)$/, find: (w) => {
    if (/^config$/i.test(w[0] ?? '') && /^set$/i.test(w[1] ?? '') && /^(?:requirepass|masterauth)$/i.test(w[2] ?? '')) {
      return w[3] && !w[3].startsWith('$') ? [3] : [];
    }
    if (!/^auth$/i.test(w[0] ?? '')) return [];
    const idx = w.length >= 3 ? 2 : 1;
    return w[idx] && !w[idx].startsWith('$') ? [idx] : [];
  } },
  // Windows `net user NAME PASSWORD [/add]` and `net use [X:] \\\\server\\share PASSWORD
  // [/user:NAME]`. Its options start with `/`, so they are dropped here; `*` prompts.
  { programs: /^net(?:\.exe)?$/i, find: (all) => {
    const at = all.flatMap((word, k) => (word[0] === '/' ? [] : [k]));
    const w = at.map((k) => all[k]);
    let k = -1;
    if (/^user$/i.test(w[0] ?? '') && w.length >= 3) k = 2;
    if (/^use$/i.test(w[0] ?? '')) {
      let share = 1;
      if (/^(?:[a-z]:|\*|lpt\d:)$/i.test(w[share] ?? '')) share += 1;
      if ((w[share] ?? '').startsWith('\\\\')) k = share + 1;
    }
    if (k < 0 || !w[k] || w[k] === '*') return [];
    return [at[k]];
  } },
  // FreeRDP: `xfreerdp /u:NAME /p:PASSWORD` (and `/gp:` for the gateway); the option name stays.
  { programs: /^(?:xfreerdp3?|wlfreerdp3?|sdl-freerdp3?|sdl3-freerdp|wfreerdp(?:\.exe)?)$/i,
    find: (w) => w.flatMap((word, k) => (/^\/g?p:./i.test(word) ? [k] : [])),
    span: (word) => [word.indexOf(':') + 1, word.length] },
  // `sqlplus NAME/PASSWORD@db`: the part between `/` and `@`; `/nolog` and `/ as sysdba` have none.
  { programs: /^(?:sqlplus|sqlldr|expdp|impdp)(?:\.exe)?$/i,
    find: (w) => (/^[A-Za-z0-9_$#.]+\/[^@/]/.test(w[0] ?? '') ? [0] : []),
    span: (word) => [word.indexOf('/') + 1, word.includes('@') ? word.indexOf('@') : word.length] },
  // RMAN names each connection: `rman target sys/PASSWORD@db catalog rco/PASSWORD@rcat`
  // (and `auxiliary`), or `target=sys/PASSWORD@db`. `target /` has no password.
  { programs: /^rman(?:\.exe)?$/i,
    find: (w) => w.flatMap((word, k) => (
      /^(?:target|catalog|auxiliary)=[A-Za-z0-9_$#.]+\/[^@/]/i.test(word)
      || (/^(?:target|catalog|auxiliary)$/i.test(w[k - 1] ?? '') && /^[A-Za-z0-9_$#.]+\/[^@/]/.test(word))
        ? [k] : [])),
    span: (word) => [word.indexOf('/') + 1, word.includes('@') ? word.indexOf('@') : word.length] },
  // MinIO client: `mc alias set NAME URL ACCESS SECRET`, older `mc config host add NAME URL ACCESS SECRET`.
  { programs: /^mc$/, find: (w) => {
    if (w[0] === 'alias' && w[1] === 'set') return [5];
    if (w[0] === 'config' && w[1] === 'host' && w[2] === 'add') return [6];
    return [];
  } },
  // NetworkManager: `nmcli dev wifi connect SSID password PASSWORD`, `… wifi-sec.psk PASSWORD`.
  { programs: /^nmcli$/, find: (w) => w.flatMap((word, k) => (/^(?:password|wifi-sec\.psk|802-1x\.password)$/.test(word) ? [k + 1] : [])) },
  // `wpa_passphrase SSID PASSPHRASE`.
  { programs: /^wpa_passphrase$/, find: (w) => [1] },
  // `dotnet user-secrets set KEY VALUE`: the value is the second operand and
  // the key names a setting, not a secret word, so the assignment rule misses
  // it. `find` only sees the operands, so an option before the key
  // (`set --project ./src/Api KEY VALUE`) is already out of the way.
  { programs: /^dotnet$/, takesValue: /^(?:-p|--project|--id)$/, find: (w) => {
    if (w[0] !== 'user-secrets' || w[1] !== 'set') return [];
    return w.length >= 4 ? [3] : [];
  } },
];

/**
 * Commands that read a secret from standard input, so whatever `echo`,
 * `printf` or a `<<<` here-string feeds them is that secret:
 * `echo PW | docker login --password-stdin`, `echo TOKEN | gh auth login
 * --with-token`, `echo PW | sudo -S …`, `echo 'user:PW' | chpasswd`.
 * Returns 'secret', 'userpass' (chpasswd's `user:password` lines) or null.
 */
const STDIN_SECRET_FLAG = /^--(?:password|passwd|token|secret)-stdin$|^--stdin-(?:password|token)$|^--with-token$/;
const STDIN_PROGRAMS = /^(?:echo|printf|sudo|chpasswd|passwd|htpasswd|gpg2?|openssl|docker|podman|wrangler|cryptsetup|vault)$/;
function readsSecretFromStdin(grouped) {
  // A quoted `sh -c "docker login --password-stdin"` is one grouped word here.
  const words = grouped.flatMap((w) => w.split(/\s+/));
  if (words.some((w) => STDIN_SECRET_FLAG.test(w))) return 'secret';
  // The program and at most two wrappers before it (`sudo env docker …`):
  // each look reads the rest of the command once, so the scan stays linear.
  for (let k = 0, looked = 0; k < words.length && looked < 3; k += 1) {
    const name = programOf(words[k]);
    if (!STDIN_PROGRAMS.test(name) || name === 'echo' || name === 'printf') continue;
    looked += 1;
    const rest = words.slice(k + 1);
    const has = (...pair) => rest.some((w, i) => w === pair[0] && (pair.length === 1 || rest[i + 1] === pair[1]));
    if (name === 'chpasswd') return 'userpass';
    if (name === 'sudo') {
      // Options come before the command; -u/-g/-p/-C/-h/-U/-r/-t/-D take a value.
      for (let i = 0; i < rest.length && rest[i][0] === '-'; i += 1) {
        if (rest[i] === '--stdin' || /^-[A-Za-z]*S[A-Za-z]*$/.test(rest[i])) return 'secret';
        if (/^-[ugpChUrtD]$/.test(rest[i])) i += 1;
      }
      // `sudo echo SECRET | docker login --password-stdin`: the secret is printed
      // by the command sudo wraps, so sudo's own flags say nothing. Look for the
      // sink in the rest of the pipeline instead -- the loop that walks the words
      // skips `echo`/`printf`, so it never reaches docker on its own.
      const sink = rest.find((w) => /^(?:docker|podman|nerdctl|buildah)$/.test(programOf(w)));
      if (sink && rest.some((w) => w === '--password-stdin' || w === '--password-stdin=true')) return 'secret';
    }
    if (name === 'passwd' && has('--stdin')) return 'secret';
    if (name === 'htpasswd' && rest.some((w) => /^-[A-Za-z]*i[A-Za-z]*$/.test(w))) return 'secret';
    if (/^gpg2?$/.test(name) && (has('--passphrase-fd', '0') || has('--passphrase-fd=0'))) return 'secret';
    if (name === 'openssl' && rest.some((w, i) => /^-pass(?:in|out)?$/.test(w) && /^(?:stdin|fd:0)$/.test(rest[i + 1] ?? ''))) return 'secret';
    if ((name === 'docker' || name === 'podman') && rest[0] === 'secret' && rest[1] === 'create' && rest.slice(2).includes('-')) return 'secret';
    if ((name === 'docker' || name === 'podman') && has('--password-stdin')) return 'secret';
    if (name === 'wrangler' && has('secret', 'put')) return 'secret';
    if (name === 'cryptsetup' && (has('--key-file', '-') || has('--key-file=-') || has('-d', '-'))) return 'secret';
    if (name === 'vault' && rest[0] === 'login' && rest.includes('-')) return 'secret';
  }
  return null;
}

/**
 * The words `echo` or `printf` prints, as [start, end] spans: echo's operands
 * after its -n/-e/-E options, printf's arguments (or its format when it has
 * none and no `%`). Null for anything else, or when the output is built by a
 * command substitution, which is not the secret itself.
 */
/** Drops a leading `sudo` (and its options) so `sudo echo …` reads as `echo …`. */
function withoutSudo(text, words) {
  if (!words.length) return words;
  let index = words.findIndex(([start, end]) => programOf(text.slice(start, end)) === 'sudo');
  if (index !== 0) return words;
  let k = 1;
  while (k < words.length) {
    const word = text.slice(words[k][0], words[k][1]);
    if (!word.startsWith('-')) break;
    // -u/-g/-p/-C/-h/-U/-r/-t/-D take a value.
    k += /^-[ugpChUrtD]$/.test(word) ? 2 : 1;
  }
  return words.slice(k);
}

function printedWords(text, words) {
  const at = words.findIndex(([start, end]) => {
    const name = programOf(text.slice(start, end));
    return name === 'echo' || name === 'printf' || STDIN_PROGRAMS.test(name) || POSITIONAL_SECRETS.some((h) => h.programs.test(name));
  });
  if (at < 0) return null;
  const name = programOf(text.slice(words[at][0], words[at][1]));
  if (name !== 'echo' && name !== 'printf') return null;
  const tail = text.slice(words[at][1], words.at(-1)[1]);
  if (tail.includes('`') || tail.includes('$(')) return null;
  let operands = words.slice(at + 1);
  if (name === 'echo') {
    while (operands.length && /^-[neE]+$/.test(text.slice(operands[0][0], operands[0][1]))) operands = operands.slice(1);
    return operands;
  }
  while (operands.length && text.slice(operands[0][0], operands[0][1]) === '--') operands = operands.slice(1);
  if (operands.length > 1) return operands.slice(1);
  return operands.length && !text.slice(operands[0][0], operands[0][1]).includes('%') ? operands : null;
}

/**
 * Secrets a command takes as a positional argument rather than behind a flag
 * or after `=`: `npm config set …:_authToken VALUE`, `aws configure set
 * aws_secret_access_key VALUE`, `git config github.token VALUE`, rclone's
 * `key value` pairs and `htpasswd -b`'s password. Words are split on spaces
 * and quotes (so a JSON-wrapped command reads like a bare one), commands on
 * `;`, `|`, `&` and newlines. One pass; each command's words are read once.
 */
function redactPositionalSecrets(text, bump, { positional = true, stdin = true, replacement = marker('secret') } = {}) {
  const found = positionalSecretSpans(text, { positional, stdin });
  if (!found.length) return text;
  found.sort((a, b) => a[0] - b[0]);
  let out = '';
  let outCursor = 0;
  for (const [start, end] of found) {
    if (start < outCursor) continue;
    bump('secret');
    out += text.slice(outCursor, start) + replacement;
    outCursor = end;
  }
  return out + text.slice(outCursor);
}

/** The [start, end] spans redactPositionalSecrets masks. */
function positionalSecretSpans(text, passes) {
  const n = text.length;
  const found = [];
  // Quoted arguments read as one word. A command quoted inside one
  // (`cf ssh app -c "npm config set …"`) is scanned on its own afterwards.
  const grouped = new Map();
  // Two passes over the same words. The positional pass groups a quoted
  // argument only after a positional program, as before, so a command quoted
  // inside `sh -c "…"` or `echo "…" >> file` is still read word by word. The
  // stdin pass groups one after echo/printf and the stdin readers, so a fed
  // value holding `;` or `|` stays one value.
  const scan = (stdinPass) => {
  let words = [];
  let wordStart = -1;
  const isBoundary = (c, i) => c === 32 || c === 9 || c === 34 || c === 39 || c === 96
    || (c === 92 && (text.charCodeAt(i + 1) === 34 || text.charCodeAt(i + 1) === 39));
  // Once the command's program is known, a quoted argument (`'a;b'`, `"a|b"`,
  // or JSON-escaped `\"a&b\"`) is one word, so `;`, `&` or `|` inside a
  // password does not end the command. Before the program, quotes are only
  // boundaries: `"cmd": "npm …"` must not become one word. `noClose` remembers
  // where a quote of each kind was already found unmatched, so a line full of
  // stray quotes is still read once.
  let programSeen = false;
  const noClose = { 34: -1, 39: -1, 92: -1 };
  const quotedEnd = (i) => {
    const c = text.charCodeAt(i);
    const escaped = c === 92;
    const q = escaped ? text.charCodeAt(i + 1) : c;
    if (q !== 34 && q !== 39) return null;
    const prev = i > 0 ? text.charCodeAt(i - 1) : 32;
    if (!(prev === 32 || prev === 9 || prev === 61)) return null;
    const kind = escaped ? 92 : q;
    if (i < noClose[kind]) return null;
    const open = escaped ? 2 : 1;
    for (let j = i + open; j < n; j += 1) {
      const d = text.charCodeAt(j);
      if (d === 10 || d === 13) { noClose[kind] = j; return null; }
      if (escaped ? (d === 92 && text.charCodeAt(j + 1) === q) : (d === q && text.charCodeAt(j - 1) !== 92)) {
        return { start: i + open, end: j, next: j + open };
      }
    }
    noClose[kind] = n;
    return null;
  };
  const pushWord = (start, end) => {
    words.push([start, end]);
    if (!programSeen) {
      const name = programOf(text.slice(start, end));
      programSeen = stdinPass ? STDIN_PROGRAMS.test(name) : POSITIONAL_SECRETS.some((h) => h.programs.test(name));
    }
  };
  // A value fed to a command that reads a secret from stdin: what the command
  // before the pipe printed, or the command's own `<<<` here-string.
  let printed = null;
  const maskFed = ([start, end], kind) => {
    if (kind === 'userpass') {
      const colon = text.indexOf(':', start);
      if (colon < 0 || colon >= end - 1) return;
      start = colon + 1;
    }
    const value = text.slice(start, end);
    if (end - start < 4 || MARKER.test(value) || value.startsWith('[REDACTED') || REFERENCE.test(value) || PLACEHOLDER.test(value)) return;
    found.push([start, end]);
  };
  const endCommand = (pipe = false) => {
    programSeen = false;
    if (!words.length) return;
    const fedBy = printed;
    printed = null;
    const texts = words.map(([start, end]) => text.slice(start, end));
    const kind = stdinPass ? readsSecretFromStdin(texts) : null;
    if (kind) {
      for (const span of fedBy ?? []) maskFed(span, kind);
      texts.forEach((w, k) => {
        if (w === '<<<' && k + 1 < words.length) maskFed(words[k + 1], kind);
        else if (w.startsWith('<<<') && w.length > 3) maskFed([words[k][0] + 3, words[k][1]], kind);
      });
    }
    if (pipe && stdinPass) printed = printedWords(text, withoutSudo(text, words));
    if (stdinPass) { words = []; return; }
    // The first word that names a known program, or, when its handler finds
    // nothing, the next one: in `docker run --network net node npm config set
    // …`, `net` is a network's name and npm owns the secret. At most four are
    // tried, so a line of program-like words stays linear.
    for (let at = 0, tried = 0; at < words.length && tried < 4; at += 1) {
      const name = programOf(text.slice(words[at][0], words[at][1]));
      const handler = POSITIONAL_SECRETS.find((h) => h.programs.test(name));
      if (!handler) continue;
      tried += 1;
      const before = found.length;
      const positional = [];
      const flags = [];
      for (let k = at + 1; k < words.length; k += 1) {
        const w = text.slice(words[k][0], words[k][1]);
        if (w.length > 1 && w[0] === '-') {
          flags.push(w);
          if (handler.takesValue?.test(w)) k += 1;
        } else positional.push(k);
      }
      const values = positional.map((k) => text.slice(words[k][0], words[k][1]));
      for (const index of handler.find(values, flags)) {
        if (index >= positional.length) continue;
        let [start, end] = words[positional[index]];
        if (handler.span) {
          const [from, to] = handler.span(text.slice(start, end));
          if (from <= 0 || to <= from) continue;
          end = start + to;
          start += from;
        }
        const value = text.slice(start, end);
        if (end - start < 6 || value.startsWith('[REDACTED') || MARKER.test(value) || REFERENCE.test(value) || PLACEHOLDER.test(value)) continue;
        found.push([start, end]);
      }
      if (found.length > before) break;
    }
    words = [];
  };
  for (let i = 0; i <= n; i += 1) {
    const c = i < n ? text.charCodeAt(i) : 10;
    if (programSeen && wordStart < 0 && (c === 34 || c === 39 || c === 92)) {
      const quoted = quotedEnd(i);
      if (quoted) {
        pushWord(quoted.start, quoted.end);
        if (quoted.end - quoted.start > 6) grouped.set(quoted.start, [quoted.start, quoted.end]);
        i = quoted.next - 1;
        continue;
      }
    }
    const separator = c === 59 || c === 124 || c === 38 || c === 10 || c === 13;
    if (separator || isBoundary(c, i)) {
      if (wordStart >= 0) { pushWord(wordStart, i); wordStart = -1; }
      // A single `|` (or `|&`) pipes; `||` does not.
      if (separator) endCommand(c === 124 && text.charCodeAt(i + 1) !== 124 && text.charCodeAt(i - 1) !== 124);
      continue;
    }
    if (wordStart < 0) wordStart = i;
  }
  };
  if (passes.positional) scan(false);
  if (passes.stdin) scan(true);
  for (const [from, to] of grouped.values()) {
    for (const [a, b] of positionalSecretSpans(text.slice(from, to), passes)) found.push([from + a, from + b]);
  }
  return found;
}

/**
 * Runs `fn` with shell backslash line continuations (`\\\n` / `\\\r\n`)
 * temporarily joined as single spaces, then restores the original line breaks
 * in the masked output so multi-line commands redact like single-line ones.
 */
export function withLineContinuations(input, fn) {
  if (typeof input !== 'string' || (!input.includes('\\\n') && !input.includes('\\\r\n'))) return fn(input);
  const slots = [];
  let joined = '';
  let last = 0;
  for (let i = 0; i < input.length; i += 1) {
    if (input.charCodeAt(i) !== 92) continue; // '\'
    const next = input.charCodeAt(i + 1);
    const len = next === 10 ? 2 : (next === 13 && input.charCodeAt(i + 2) === 10) ? 3 : 0;
    if (!len) continue;
    joined += input.slice(last, i);
    slots.push([joined.length, input.slice(i, i + len)]);
    joined += ' ';
    i += len - 1;
    last = i + 1;
  }
  if (!slots.length) return fn(input);
  joined += input.slice(last);
  const masked = fn(joined);
  if (masked === joined) return input;

  let out = '';
  let p = 0;
  let q = 0;
  let slotIdx = 0;
  while (q < masked.length) {
    if (masked.startsWith('[REDACTED', q)) {
      const close = masked.indexOf(']', q);
      if (close === -1) { out += masked.slice(q); break; }
      const qEnd = close + 1;
      out += masked.slice(q, qEnd);
      q = qEnd;
      const nextRedacted = masked.indexOf('[REDACTED', q);
      const literal = nextRedacted === -1 ? masked.slice(q) : masked.slice(q, nextRedacted);
      if (nextRedacted === -1) p = joined.length - literal.length;
      else if (literal.length > 0) { const sync = joined.indexOf(literal, p); if (sync !== -1) p = sync; }
      while (slotIdx < slots.length && slots[slotIdx][0] < p) slotIdx += 1;
      continue;
    }
    if (slotIdx < slots.length && p === slots[slotIdx][0] && masked[q] === ' ') {
      out += slots[slotIdx][1];
      slotIdx += 1;
    } else {
      out += masked[q];
    }
    p += 1;
    q += 1;
  }
  return out;
}

/** Masks secrets piped via echo/printf or fed via <<< here-strings to commands that read them from stdin. */
export function redactStdinSecrets(text, bump = () => {}, replacement = marker('secret')) {
  return redactPositionalSecrets(text, bump, { positional: false, stdin: true, replacement });
}

/**
 * Only the command-structure rules: a program's own password flag
 * (`keytool -storepass`, `zip -P`, `smbclient -U user%pw`) and a secret given
 * as an operand (`git config github.token VALUE`, `htpasswd -b FILE USER PW`).
 * The pull-request report keeps its own pattern list (src/report.mjs) and runs
 * these too, so a command whose secret the trace masks is masked there as well.
 */
const SQL_PASSWORD_CLAUSE = /(\b(?:(?:CREATE|ALTER)\s+(?:USER|ROLE)\b[^\r\n;]{1,120}?\bPASSWORD|(?:(?:CREATE|ALTER)\s+(?:USER|ROLE)|GRANT)\b[^\r\n;]{1,160}?\bIDENTIFIED\s+BY)\s+')(?!\[REDACTED|\$)([^'\r\n]{6,})(')/gi;
const SQL_PASSWORD_FN = /(\bSET\s+PASSWORD\b[^\r\n;]{0,120}?=\s*PASSWORD\s*\(\s*')(?!\[REDACTED|\$)([^'\r\n]{6,})('\s*\))/gi;

function redactSqlPasswords(text, bump, replacement) {
  let out = text.replace(SQL_PASSWORD_CLAUSE, (_, prefix, _secret, suffix) => {
    bump('secret');
    return `${prefix}${replacement}${suffix}`;
  });
  out = out.replace(SQL_PASSWORD_FN, (_, prefix, _secret, suffix) => {
    bump('secret');
    return `${prefix}${replacement}${suffix}`;
  });
  return out;
}

const KUBECTL_START = /\bkubectl(?:\.exe)?\b/gi;
const KUBECTL_SUBCOMMAND = /\bcreate\s+secret\s+(?:generic|tls|docker-registry)\b/i;
const KUBECTL_FROM_LITERAL = /(--from-literal(?:=|\s+))(?:'([^'\s=]+=)([^'\r\n]{1,})'|"([^"\s=]+=)([^"\r\n]{1,})"|\\"([^\s=\\"]+=)((?:[^"\\\r\n]|\\(?!["'])){1,})\\"|([^\s="'\\]+=)(?:\\"((?:[^"\\\r\n]|\\(?!["'])){1,})\\"|"(?:([^"\r\n]{1,}))"|'([^'\r\n]{1,})'|((?!\[REDACTED|\$)[^\s"'&;|<>\\]{1,})))/gi;

function findSegmentEnd(text, start) {
  let quote = 0;
  for (let i = start; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c === 10 || c === 13) return i;
    if (c === 92 && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (quote === 0 && next === 34) { quote = -34; i += 1; continue; }
      if (quote === -34 && next === 34) { quote = 0; i += 1; continue; }
      if (quote !== 39) { i += 1; continue; }
    }
    if (quote === 0) {
      if (c === 34 || c === 39) { quote = c; continue; }
      if (c === 59 || c === 38 || c === 124) return i;
    } else if (quote > 0 && c === quote) {
      quote = 0;
    }
  }
  return text.length;
}

function redactKubectlSecretLiterals(text, bump, replacement) {
  if (!text.includes('--from-literal')) return text;
  KUBECTL_START.lastIndex = 0;
  let out = '';
  let cursor = 0;
  for (let m; (m = KUBECTL_START.exec(text)) !== null;) {
    const segStart = m.index;
    if (segStart < cursor) continue;
    const segEnd = findSegmentEnd(text, segStart);
    const segment = text.slice(segStart, segEnd);
    if (!KUBECTL_SUBCOMMAND.test(segment)) { KUBECTL_START.lastIndex = segEnd; continue; }
    const maskedSeg = segment.replace(
      KUBECTL_FROM_LITERAL,
      (full, flag, osKey, osVal, odKey, odVal, eoKey, eoVal, key, escD, dbl, sgl, bare) => {
        const val = osVal ?? odVal ?? eoVal ?? escD ?? dbl ?? sgl ?? bare;
        if (!val || val.startsWith('$') || val.startsWith('[REDACTED')) return full;
        bump('secret');
        if (osKey !== undefined) return `${flag}'${osKey}${replacement}'`;
        if (odKey !== undefined) return `${flag}"${odKey}${replacement}"`;
        if (eoKey !== undefined) return `${flag}\\"${eoKey}${replacement}\\"`;
        if (escD !== undefined) return `${flag}${key}\\"${replacement}\\"`;
        if (dbl !== undefined) return `${flag}${key}"${replacement}"`;
        if (sgl !== undefined) return `${flag}${key}'${replacement}'`;
        return `${flag}${key}${replacement}`;
      },
    );
    if (maskedSeg !== segment) {
      out += text.slice(cursor, segStart) + maskedSeg;
      cursor = segEnd;
      KUBECTL_START.lastIndex = segEnd;
    }
  }
  return cursor > 0 ? out + text.slice(cursor) : text;
}

export function redactCommandSecrets(text, bump = () => {}, replacement = marker('secret')) {
  let out = redactFlagSecrets(String(text ?? ''), bump, replacement);
  out = redactPositionalSecrets(out, bump, { positional: true, stdin: false, replacement });
  out = redactKubectlSecretLiterals(out, bump, replacement);
  return redactSqlPasswords(out, bump, replacement);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GIT_SHA = /^[0-9a-f]{7,40}$/i;
// A value of hex digits only, or a UUID, is still masked under a name that can
// only mean a credential: Datadog API keys and Twilio auth tokens are 32 hex
// digits, Heroku API keys and Postmark server tokens are UUIDs. A name that
// could hold a commit id, a hash or a cache key (`cache_key`, `token_sha`,
// `GIT_COMMIT`, `REQUEST_ID`) keeps such a value readable, as before.
const HEX_SECRET = /^[0-9a-f]{32,}$/i;
const HEX_SECRET_NAME = /(?:api|access|secret|private|auth)[_.-]?key$|(?:auth|access|api|bearer|refresh|bot|server)[_.-]?token$|secret$|passw(?:or)?d$/i;
const NOT_A_CREDENTIAL_NAME = /hash|commit|digest|checksum|fingerprint|etag|cache|nonce|salt|(?:^|[_.-])(?:id|rev|ref)(?:[_.-]|$)/i;
// `sha` only as a word of its own (`token_sha`, `sha256_key`, `commitSha`), so
// `SHARED_SECRET`, `SHAREPOINT_CLIENT_SECRET` or `marshal_secret` are not
// mistaken for a hash name.
const SHA_NAME_SEGMENT = /(?:^|[_.-])sha(?:1|224|256|384|512)?(?:[_.-]|$)/i;
const SHA_NAME_CAMEL = /[a-z0-9](?:Sha(?:1|224|256|384|512)?(?![a-z])|SHA(?:1|224|256|384|512)?(?![A-Za-z]))/;
function hexSecretUnderName(name, value) {
  return (UUID.test(value) || HEX_SECRET.test(value))
    && HEX_SECRET_NAME.test(name) && !NOT_A_CREDENTIAL_NAME.test(name)
    && !SHA_NAME_SEGMENT.test(name) && !SHA_NAME_CAMEL.test(name);
}
const REFERENCE = /^(?:\$|%|<|\{\{|process\.env|os\.environ|env\.|ENV\[)/;
const PATHLIKE = /^(?:\.{0,2}\/|~\/|[A-Za-z]:\\|https?:\/\/)/;
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const URL_CREDENTIALS = /^[a-z][a-z0-9+.-]*:\/\/[^/\s@]+@/i;
const SECRET_QUERY_PARAM = /^(?:.*(?:token|key|sig|signature|secret|auth|password|passwd|pwd)|code|x-amz-.*)$/i;
const SECRET_ENV_KEY = /(?:^|[_.-])(?:api[_-]?key|access[_-]?key|secret[_-]?key|private[_-]?key|client[_-]?secret|secret|token|passwd|password|pass|pwd|credentials?|auth[_-]?(?:key|token|secret)?|dsn|database[_-]?url|db[_-]?url|signing[_-]?key|webhook[_-]?(?:secret|url)|connection[_-]?(?:str|string|url|uri)|key)(?:[_.-]|$)/i;
const ORDINARY_SETTING = /^(?:[A-Za-z]+(?:[_-][A-Za-z]+)*\/[A-Za-z0-9+_.-]+|[a-z0-9-]+(?:\.[a-z0-9-]+)+|[a-z]{2,3}_[A-Z]{2}(?:\.[A-Za-z0-9-]+)?)$/;
const PLACEHOLDER = /^(?:(?:x+|\*+|\.+|-+)$|your[_-]|my[_-]|example|placeholder|changeme|redacted|dummy|test|null|none|undefined|true|false)/i;

function isOrdinaryUrl(value) {
  let parsed;
  try { parsed = new URL(value); } catch { return false; }
  if (parsed.username || parsed.password) return false;
  for (const [name, paramValue] of parsed.searchParams.entries()) {
    if (SECRET_QUERY_PARAM.test(name) || looksLikeSecretValue(paramValue, { minLength: 16, minEntropy: 3.5 })) return false;
  }
  for (const segment of parsed.pathname.split('/').filter(Boolean)) {
    if (looksLikeSecretValue(segment, { minLength: 14, minEntropy: 3.3 }) || (segment.length >= 24 && shannonEntropy(segment) >= 3.2)) return false;
  }
  return true;
}

/** Shannon entropy in bits per character. */
export function shannonEntropy(value) {
  const text = String(value ?? '');
  if (!text) return 0;
  const counts = new Map();
  for (const char of text) counts.set(char, (counts.get(char) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) {
    const p = count / text.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

/**
 * Does a value found after a secret word look like a real secret? Long and
 * mixed enough that it is not a setting, a word or a reference.
 */
export function looksLikeSecretValue(value, { minLength = 16, minEntropy = 3.5 } = {}) {
  const text = String(value ?? '');
  if (text.length < minLength) return false;
  if (MARKER.test(text) || UUID.test(text) || REFERENCE.test(text) || PATHLIKE.test(text) || PLACEHOLDER.test(text)) return false;
  // A SHA after "token" is still a git SHA most of the time (`--token-sha`,
  // `cache_key: <sha>`); hex secrets of the same length are rare enough to
  // accept the miss in exchange for never eating commit ids.
  if (GIT_SHA.test(text)) return false;
  if (/^\d+$/.test(text)) return false;
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((re) => re.test(text)).length;
  if (classes < 2) return false;
  return shannonEntropy(text) >= minEntropy;
}

/**
 * Values worth masking from a .env file's text. Short values, booleans,
 * numbers, references, and ordinary non-secret settings ("production",
 * "America/New_York", "smtp.example.com") are left readable, while
 * secret-named keys, URLs carrying credentials (`scheme://user:pass@host`),
 * and random credential-like values are masked.
 */
export function envSecretValues(content, { minLength = 8 } = {}) {
  const values = new Set();
  for (const rawLine of String(content ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1];
    let value = match[2].trim();
    const quote = value[0];
    const quoted = (quote === '"' || quote === "'") ? value.match(/^(["'])(.*)\1(?:\s+#.*)?$/) : null;
    if (quoted) value = quoted[2];
    else value = value.replace(/\s+#.*$/, '');
    if (value.length < minLength) continue;
    if (/^(?:true|false|yes|no|on|off|null|none)$/i.test(value) || /^-?\d+(?:\.\d+)?$/.test(value)) continue;
    if (REFERENCE.test(value)) continue;
    if (URL_CREDENTIALS.test(value)) {
      values.add(value);
      continue;
    }
    const isFilePath = /^(?:\.{0,2}\/|~\/|[A-Za-z]:\\)/.test(value);
    if (isFilePath) continue;
    if (SECRET_ENV_KEY.test(key)) {
      values.add(value);
      continue;
    }
    if (URL_SCHEME.test(value)) {
      if (!isOrdinaryUrl(value)) values.add(value);
      continue;
    }
    if (PLACEHOLDER.test(value) || PATHLIKE.test(value) || ORDINARY_SETTING.test(value)) continue;
    if (looksLikeSecretValue(value)) values.add(value);
  }
  return [...values];
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Normalises user-defined patterns: `{ type?, pattern }` where pattern is a
 * RegExp or a string. Strings are compiled as regular expressions; every
 * pattern is made global. Invalid patterns throw with the offending source,
 * so a bad setting fails loudly instead of silently masking nothing.
 */
export function compileExtraPatterns(patterns = []) {
  return patterns.map((entry, index) => {
    const spec = typeof entry === 'string' || entry instanceof RegExp ? { pattern: entry } : entry ?? {};
    const type = String(spec.type ?? 'custom').toLowerCase().replace(/[^a-z0-9_]+/g, '_') || 'custom';
    let pattern = spec.pattern;
    try {
      if (typeof pattern === 'string') pattern = new RegExp(pattern, 'g');
      else if (pattern instanceof RegExp) pattern = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
      else throw new Error('pattern must be a string or RegExp');
    } catch (error) {
      throw new Error(`invalid redaction pattern #${index + 1} (${spec.pattern}): ${error.message}`);
    }
    if (pattern.test('')) throw new Error(`invalid redaction pattern #${index + 1} (${spec.pattern}): matches empty text`);
    pattern.lastIndex = 0;
    return { type, pattern, group: spec.group };
  });
}

/**
 * Builds a reusable redactor. Options:
 *   - enabled (default true): false returns text untouched, for local debugging.
 *   - envValues: exact values to mask (see envSecretValues).
 *   - extraPatterns: user-defined patterns (see compileExtraPatterns).
 *   - assignments (default true): the high-entropy key/token/secret rule.
 */
export function createRedactor({ enabled = true, envValues = [], extraPatterns = [], assignments = true } = {}) {
  const rules = [...DEFAULT_RULES, ...compileExtraPatterns(extraPatterns)].map((rule) => {
    const flags = rule.group && !rule.pattern.hasIndices ? `${rule.pattern.flags}d` : rule.pattern.flags;
    return { ...rule, pattern: new RegExp(rule.pattern.source, flags) };
  });
  const exactValues = [...new Set(envValues.map(String).filter((value) => value.length >= 6))]
    // Longest first, so a value that contains another is masked whole.
    .sort((a, b) => b.length - a.length);
  const envPattern = exactValues.length
    ? new RegExp(exactValues.map(escapeRegExp).join('|'), 'g')
    : null;

  function redactText(input) {
    const counts = {};
    if (!enabled || typeof input !== 'string' || !input) return { text: input, count: 0, counts };
    const bump = (type) => { counts[type] = (counts[type] ?? 0) + 1; };
    let text = withLineContinuations(input, (normalized) => {
      let cur = normalized;
      const apply = ({ type, pattern, group, test }) => {
        pattern.lastIndex = 0;
        if (!group) {
          cur = cur.replace(pattern, (match) => {
            if (MARKER.test(match) || (test && !test(match))) return match;
            bump(type);
            return marker(type);
          });
          return;
        }
        let out = '';
        let cursor = 0;
        for (let m; (m = pattern.exec(cur)) !== null;) {
          if (m[0].length === 0) { pattern.lastIndex += 1; continue; }
          const span = m.indices?.[group];
          const secret = m[group];
          if (!secret || !span || MARKER.test(secret) || (test && !test(secret))) continue;
          bump(type);
          out += cur.slice(cursor, span[0]) + marker(type);
          cursor = span[1];
        }
        if (cursor > 0) cur = out + cur.slice(cursor);
      };
      for (const rule of rules) apply(rule);
      if (envPattern) {
        envPattern.lastIndex = 0;
        cur = cur.replace(envPattern, () => { bump('env_value'); return marker('env_value'); });
      }
      // After the exact .env values, so a password that is also a whole .env
      // value is already masked and is not counted twice.
      cur = redactBasicAuth(cur, bump);
      cur = redactCurlCookies(cur, bump);
      cur = redactFlagSecrets(cur, bump);
      cur = redactPositionalSecrets(cur, bump);
      cur = redactKubectlSecretLiterals(cur, bump, marker('secret'));
      cur = redactSqlPasswords(cur, bump, marker('secret'));
      // A cloud secret store's `--value`: only where the subcommand writes one.
      if (WRITES_SECRET_VALUE.test(cur)) {
        cur = cur.replace(SECRET_VALUE_FLAG, () => { bump('secret'); return marker('secret'); });
      }
      if (assignments) {
        cur = redactSpacedFlags(cur, bump);
        cur = redactAssignments(cur, bump);
      }
      return cur;
    });
    const count = Object.values(counts).reduce((sum, n) => sum + n, 0);
    return { text, count, counts };
  }

  function redactKeyedValue(key, input, bump) {
    if (!enabled || !key || typeof input !== 'string' || !input) return input;
    const hexUnderSecretName = hexSecretUnderName(key, input);
    if (MARKER.test(input) || REFERENCE.test(input) || PATHLIKE.test(input) || PLACEHOLDER.test(input)) return input;
    if ((UUID.test(input) || GIT_SHA.test(input)) && !hexUnderSecretName) return input;
    if (/^authorization$/i.test(key)) {
      // A keyed header value: the whole string is one header, so none of the
      // source-code concerns that shaped the pattern rule reach here. Any scheme
      // is accepted.
      //
      // `Bearer`/`Basic`/`Token`/`Bot` stay unconditional, exactly as on `main`.
      // Gating them behind `looksLikeSecretValue` returned `Bearer abc12345`,
      // `Token aaaabbbbcccc` and `Bearer test-token` in the clear -- values a key
      // named `authorization` holds are credentials whatever they look like.
      const auth = /^([A-Za-z][A-Za-z0-9._-]*\s+)([A-Za-z0-9._~+/=:-]{8,})$/.exec(input);
      if (auth && (/^(?:Bearer|Basic|Token|Bot)$/i.test(auth[1].trim()) || looksLikeSecretValue(auth[2]))) {
        bump('authorization');
        return `${auth[1]}${marker('authorization')}`;
      }
      if (looksLikeSecretValue(input)) { bump('authorization'); return marker('authorization'); }
      return input;
    }
    if (/^(?:x-api-key|api-key)$/i.test(key) && /^[A-Za-z0-9._~+/=-]{16,}$/.test(input)) {
      bump('authorization');
      return marker('authorization');
    }
    if (/^aws_?secret_?access_?key$/i.test(key) && /^[A-Za-z0-9/+=]{40}$/.test(input)) {
      bump('aws_secret_access_key');
      return marker('aws_secret_access_key');
    }
    if (assignments && secretPrefixStart(key, key.length, 0) !== -1) {
      const passwordish = /pass|pwd/i.test(key);
      const isSecret = hexUnderSecretName || (passwordish
        ? looksLikeSecretValue(input, { minLength: 8, minEntropy: 2.5 })
        : looksLikeSecretValue(input));
      if (isSecret) { bump('secret'); return marker('secret'); }
    }
    return input;
  }

  /** Redacts every string inside a JSON-like value (tool arguments, tool
   * results, HTTP headers), using parent object keys when values hold bare
   * credentials while leaving keys, numbers and structure alone. */
  /**
   * Splits a masked command line back into `count` arguments.
   *
   * The command line is the argv joined with single spaces, and redaction only
   * ever replaces a token with `[REDACTED]`, which holds no space. So splitting
   * on spaces restores the original boundaries unless an argument itself held a
   * space; when the split does not land on `count` parts the caller keeps the
   * per-element result, which is no worse than before.
   */
  function joinArgvForRedaction(args) {
    const wrapped = [];
    const tokens = [];
    for (let i = 0; i < args.length; i += 1) {
      const el = args[i];
      if (/[\r\n]/.test(el)) return { command: args.join(' '), wrapped: null };
      if (el === '' || /[ \t]/.test(el)) {
        wrapped.push(true);
        tokens.push(`"${el.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`);
      } else {
        wrapped.push(false);
        tokens.push(el);
      }
    }
    return { command: tokens.join(' '), wrapped };
  }

  function splitMaskedCommand(maskedText, count, wrapped = null) {
    if (!wrapped) {
      const parts = maskedText.split(' ');
      return parts.length === count ? parts : null;
    }
    const parts = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < maskedText.length; i += 1) {
      const ch = maskedText[i];
      if (inQuotes) {
        cur += ch;
        if (ch === '\\' && i + 1 < maskedText.length) { cur += maskedText[++i]; continue; }
        if (ch === '"') inQuotes = false;
        continue;
      }
      if (ch === '"' && cur === '' && wrapped[parts.length]) { inQuotes = true; cur += ch; continue; }
      if (ch === ' ') { parts.push(cur); cur = ''; continue; }
      cur += ch;
    }
    parts.push(cur);
    if (parts.length !== count) return null;
    return parts.map((part, idx) => {
      if (!wrapped[idx]) return part;
      if (part.length >= 2 && part.startsWith('"') && part.endsWith('"')) {
        return part.slice(1, -1).replace(/\\(["\\])/g, '$1');
      }
      return part;
    });
  }

  function redactValue(value) {
    const counts = {};
    const merge = (more) => { for (const [type, n] of Object.entries(more)) counts[type] = (counts[type] ?? 0) + n; };
    const bump = (type) => { counts[type] = (counts[type] ?? 0) + 1; };
    const seen = new WeakMap();
    const walk = (node, parentKey = null) => {
      if (typeof node === 'string') {
        const result = redactText(node);
        merge(result.counts);
        return redactKeyedValue(parentKey, result.text, bump);
      }
      if (!node || typeof node !== 'object') return node;
      if (seen.has(node)) return seen.get(node);
      if (Array.isArray(node)) {
        // An argv array carries a call the same way a command line does, and the
        // flags only mean something next to their value:
        //
        //   ["docker","login","-u","deploy","-p",SECRET]
        //   ["redis-cli","-a",SECRET,"PING"]
        //
        // Redacting each element on its own saw `-p` and the secret as two
        // unrelated strings, so nothing matched and the secret reached the DB,
        // the FTS index, every export and the cloud upload untouched. So the
        // array is first read as one command line, and only the elements that
        // command line masked are replaced -- everything else keeps the value
        // its own scan gave it.
        const copy = [];
        seen.set(node, copy);
        const joinedMeta = node.every((child) => typeof child === 'string') ? joinArgvForRedaction(node) : null;
        const asCommand = joinedMeta ? joinedMeta.command : null;
        const masked = asCommand == null ? null : redactText(asCommand);
        // The joined read is what sees `-p SECRET` as a flag and its value. It is
        // not the whole answer: joining flattens an element's own structure, so
        // an argument that holds a whole command --
        //
        //   ["ssh", "-o", "ProxyCommand=curl -u admin:PASS host"]
        //
        // -- has no boundary left to stop at and the join finds nothing. Each
        // element is therefore also scanned on its own, and the two results are
        // merged: the join wins where it masked something, the element's own text
        // fills the rest.
        // The joined read is the only one that knows `-p` and the element after
        // it are a flag and its value, so it is asked first. Its counts are
        // merged **once** here, and only when `parts` is usable (non-null):
        // otherwise the fallback `walk` counts the same secret again.
        const parts = masked && masked.count > 0 ? splitMaskedCommand(masked.text, node.length, joinedMeta.wrapped) : null;
        if (parts) merge(masked.counts);
        for (let index = 0; index < node.length; index += 1) {
          const original = node[index];
          const joined = parts ? parts[index] : original;
          // Only an element the join *changed* comes from the join. Everything
          // else goes through `walk`, which keeps the parent key -- that is what
          // makes `{ password: ["--token", TOKEN] }` mask on the key path.
          // Taking the whole array from the join skipped those rules.
          if (joined === original) {
            copy.push(walk(original, typeof original === 'string' ? parentKey : null));
            continue;
          }
          // Masked by the join. Settle it once against the element rules too:
          // the join has no boundary inside this element, so a secret the
          // element rules catch after a `=` or a space is still here.
          const settled = redactText(joined);
          if (settled.text !== joined) merge(settled.counts);
          copy.push(settled.text);
        }
        return copy;
      }
      const copy = {};
      seen.set(node, copy);
      for (const [key, child] of Object.entries(node)) copy[key] = walk(child, key);
      return copy;
    };
    const result = walk(value);
    const count = Object.values(counts).reduce((sum, n) => sum + n, 0);
    return { value: result, count, counts };
  }

  return { enabled, redact: redactText, redactValue };
}

const defaultRedactor = createRedactor();

/**
 * Redacts secrets in one string with the default rules.
 * Returns `{ text, count, counts }`, counts keyed by secret type.
 */
export function redact(text, options) {
  return (options ? createRedactor(options) : defaultRedactor).redact(text);
}

/** Like redact(), for any JSON-like value. Returns `{ value, count, counts }`. */
export function redactValue(value, options) {
  return (options ? createRedactor(options) : defaultRedactor).redactValue(value);
}

const OFF = /^(?:0|false|off|no|disabled?)$/i;

/**
 * Redaction options from RayTrace's settings (`~/.raytrace/config.env` or
 * the environment):
 *
 *   RAYTACE_REDACT=off               turn masking off, for local debugging
 *   RAYTACE_REDACT_PATTERNS=<file>   extra patterns: a JSON array of regular
 *                                    expressions, or of { "type", "pattern" }
 *   RAYTACE_REDACT_ENV_FILES=<a,b>   .env files whose values are masked
 *                                    exactly (default: ./.env)
 *
 * Never throws: a setting that cannot be read is reported in `warnings` and
 * left out, so a typo costs that one rule, not the recording.
 */
export function redactionSettings(env = process.env, { cwd = process.cwd(), readFile = readFileSync } = {}) {
  const warnings = [];
  if (OFF.test(String(env.RAYTACE_REDACT ?? '').trim())) return { options: { enabled: false }, warnings };

  let extraPatterns = [];
  const patternsSetting = String(env.RAYTACE_REDACT_PATTERNS ?? '').trim();
  if (patternsSetting) {
    try {
      const text = patternsSetting.startsWith('[') ? patternsSetting : readFile(resolve(cwd, patternsSetting), 'utf8');
      const parsed = JSON.parse(text);
      if (!Array.isArray(parsed)) throw new Error('expected a JSON array');
      compileExtraPatterns(parsed);
      extraPatterns = parsed;
    } catch (error) {
      warnings.push(`RAYTACE_REDACT_PATTERNS ignored: ${error.message}`);
    }
  }

  const envValues = [];
  const files = String(env.RAYTACE_REDACT_ENV_FILES ?? '.env').split(',').map((file) => file.trim()).filter(Boolean);
  for (const file of files) {
    try {
      envValues.push(...envSecretValues(readFile(resolve(cwd, file), 'utf8')));
    } catch (error) {
      // The default ./.env is optional; a file the user named is not.
      if (error.code !== 'ENOENT' || env.RAYTACE_REDACT_ENV_FILES) warnings.push(`RAYTACE_REDACT_ENV_FILES: cannot read ${file}: ${error.code ?? error.message}`);
    }
  }
  return { options: { enabled: true, extraPatterns, envValues }, warnings };
}
