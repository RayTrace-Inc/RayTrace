// `raytrace report <trace-id> [--pr <n>]`: a short pull-request comment for one
// recorded prompt: the commands it ran with their exit codes, the files it
// changed, what failed and what it cost, and (with --link, for a cloud
// sandbox) a share link. Only command text and file paths go in, never tool
// output, and the text is scanned for secrets before it leaves this machine.
//
// The trace comes from this machine's evidence database, as `raytrace export`
// reads it, or from RayTrace cloud for a cloud sandbox (--sandbox rtp-…).
// Posting goes through the GitHub CLI (`gh`), signed in as you: the comment
// it made before on that pull request is updated, never another comment.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { paths } from './paths.mjs';
import { call } from './api.mjs';
import { claimWarnings } from './claim-warnings.mjs';
import { safeOneLine as oneLine } from './text-safe.mjs';
import { DEFAULT_RULES, PROVIDER_TOKENS, isContainerUserFlag, looksLikeSecretValue, redactCommandSecrets, redactStdinSecrets, withLineContinuations } from '../proxy/redact.mjs';

const SANDBOX = /^rtp-[a-f0-9]{32}$/;
export const MARKER = '<!-- raytrace-report -->';
const DASHBOARD = process.env.RAYTRACE_DASHBOARD_URL || 'https://app.raytracer.si';
const MAX_COMMANDS = 30;
const MAX_FILES = 40;
const MAX_VIOLATIONS = 40;
const MAX_CLAIMS = 10;
const COMMAND_CHARS = 120;
const WRITE_TOOLS = /^(?:Write|Edit|MultiEdit|NotebookEdit|apply_patch|patch|write_file|edit_file|create_file|replace|str_replace_editor|str_replace_based_edit_tool|text_editor)$/i;

// What a key or token looks like. A `name=value` match keeps the name.
const SECRETS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\bsk-ant-[A-Za-z0-9_-]{16,}/g,
  /\bsk-or-[A-Za-z0-9_-]{16,}/g,
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\b(?:AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}\b/g,
  /\b(?:xoxe(?:\.xox[bp])?|xox[abposr])-[A-Za-z0-9-]{10,}/g,
  /(?<![A-Za-z0-9_-])xox[cd]-[A-Za-z0-9%._+-]{20,}(?![A-Za-z0-9%._+-])/g,
  /\b[A-Za-z0-9]{14}\.atlasv1\.[A-Za-z0-9_-]{60,}\b/g, // Terraform Cloud / Enterprise API token
  /\bsl\.(?:u\.)?[A-Za-z0-9_-]{80,}\b/g, // Dropbox short-lived token
  /\bCLOJARS_[a-f0-9]{60}\b/g, // Clojars deploy token
  /(?=[A-Za-z0-9._~+/-]{16})(?<=\b[Bb]earer\s+)[A-Za-z0-9._~+/-]{16,}=*/g,
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g, // Stripe secret and restricted keys
  /\bsk_[a-f0-9]{48}\b/g, // ElevenLabs API key
  /\bnapi_[A-Za-z0-9]{40,}\b/g, // Neon API key
  /\bAPI-[A-Z0-9]{26}\b/g, // Octopus Deploy API key
  /\bwhsec_[A-Za-z0-9]{16,}/g, // Stripe webhook signing secret
  /\bAIza[0-9A-Za-z_-]{35}/g, // Google API key
  /https:\/\/hooks\.slack\.com\/(?:services|triggers)\/[A-Za-z0-9/_-]{20,}/g, // Slack webhook URL
  /https:\/\/hooks\.zapier\.com\/hooks\/catch\/\d+\/[A-Za-z0-9]{6,}\/?/g, // Zapier webhook URL
  /\bAGE-SECRET-KEY-1[QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L]{58}\b/g, // age identity secret key
  /\bsq0(?:atp|csp)-[A-Za-z0-9_-]{22,}\b/g, // Square access / OAuth token
  /\bsk\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{20,}\b/g, // Mapbox secret token
  ...PROVIDER_TOKENS.map(([, pattern]) => new RegExp(pattern.source, pattern.flags)), // #728, shared with the trace
  /\bglpat-[A-Za-z0-9_-]{20,}/g, // GitLab personal access token
  /\bnpm_[A-Za-z0-9]{36}\b/g, // npm access token
  /\bhf_[A-Za-z0-9]{30,}\b/g, // Hugging Face token
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, // JWT
  /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, // SendGrid API key
  /\bpat-(?:na1|eu1|ap1)-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\b/g, // HubSpot private app token
  /\bpat[A-Za-z0-9]{14}\.[a-f0-9]{64}\b/g, // Airtable personal access token
  /\bdo[opr]_v1_[a-f0-9]{64}\b/g, // DigitalOcean token
  /\bdp\.(?:st|ct|sa|pt|scim)\.(?:[a-z0-9_-]+\.)?[A-Za-z0-9_-]{24,}\b/g, // Doppler token
  /\bglsa_[A-Za-z0-9]{32}_[a-f0-9]{8}\b/g, // Grafana service account token
  /\blin_api_[A-Za-z0-9]{32,}\b/g, // Linear API key
  /\bsbp_[a-f0-9]{40}\b/g, // Supabase CLI/personal token
  /\bsntry[su]_[A-Za-z0-9+/=_.-]{30,}(?![A-Za-z0-9+/=_.-])/g, // Sentry auth token
  /\bPMAK-[a-fA-F0-9]{24}-[a-fA-F0-9]{34}\b/g, // Postman API key
  /\bdapi[a-f0-9]{32}(?:-\d+)?\b/g, // Databricks PAT
  /\bpplx-[A-Za-z0-9]{40,}\b/g, // Perplexity API key
  /\bpscale_(?:tkn|pw|oauth)_[A-Za-z0-9_.-]{32,}\b/g, // PlanetScale token
  /\bshp(?:at|ca|pa|ss)_[a-fA-F0-9]{32}\b/g, // Shopify access token
  /\bgsk_[A-Za-z0-9]{48,}\b/g, // Groq API key
  /\br8_[A-Za-z0-9]{37,}\b/g, // Replicate API token
  /\btvly-[A-Za-z0-9-]{20,}\b/g, // Tavily API key
  /\btskey-(?:auth|api|client)-[A-Za-z0-9_-]{20,}\b/g, // Tailscale auth/API key
  /\bre_[A-Za-z0-9]{8}_[A-Za-z0-9]{24,}\b/g, // Resend API key
  /\bops_eyJ[A-Za-z0-9+/]{100,}={0,3}(?![A-Za-z0-9+/=_-])/g, // 1Password service account token
  /\bNRAK-[A-Z0-9]{27}\b/g, // New Relic User API key
  /\bxa[ap]t-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\b/g, // Axiom API/personal token
  /\bvcp_[A-Za-z0-9]{48,}\b/g, // Vercel access token
  /\bvc[ki]_[A-Za-z0-9]{48,}\b/g, // Vercel secret/integration token
  /\bx(?:key|smtp)sib-[a-f0-9]{64}-[A-Za-z0-9]{16}\b/g, // Brevo API/SMTP key
  /(?<![A-Za-z0-9_-])csk-[A-Za-z0-9]{48}\b/g, // Cerebras API key
  /\bABSK[A-Za-z0-9+/]{40,}={0,2}(?![A-Za-z0-9+/=_-])/g, // AWS Bedrock API key
  /\bcmVmdGtuOjAxOj[A-Za-z0-9+/=_-]{40,}(?![A-Za-z0-9+/=_-])/g, // JFrog reference token
  /\bpypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{50,}/g, // PyPI upload token
  /(?<![A-Za-z0-9_-])sdk-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\b/g, // LaunchDarkly SDK key
  /\bhv[sbr]\.[A-Za-z0-9_-]{24,}/g, // HashiCorp Vault token
  /(?:\b|(?<=telegram\.org\/(?:file\/)?bot))\d{5,16}:A[A-Za-z0-9_-]{34}(?![A-Za-z0-9_-])/g, // Telegram bot token, also in the Bot API URL
  /https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_-]{60,}/g, // Discord webhook URL
  /https:\/\/chat\.googleapis\.com\/v1\/spaces\/[A-Za-z0-9_-]+\/messages\?[^\s"'`<>]*\btoken=[A-Za-z0-9_.%-]+(?:&[^\s"'`<>]*)?/g, // Google Chat webhook URL
  /https:\/\/[A-Za-z0-9-]+\.webhook\.office\.com\/webhookb2\/[A-Za-z0-9-]+@[A-Za-z0-9-]+\/IncomingWebhook\/[A-Za-z0-9]+\/[A-Za-z0-9-]+(?:\/[A-Za-z0-9-]+)?/g, // Microsoft Teams webhook URL
  /\bmrp_[A-Za-z0-9]{27,}\b/g, // Modrinth personal access token
  /\bya29\.[A-Za-z0-9_-]{30,}/g, // Google OAuth access token
  /\bATATT3xFfGF0[A-Za-z0-9_-]{30,}\b/g, // Atlassian API token
  /(?<![A-Za-z0-9_-])ATCTT3xFfGN0[A-Za-z0-9_=-]{24,}(?![A-Za-z0-9_=-])/g, // Bitbucket API token
  /(?<![A-Za-z0-9_-])HRKU-[A-Za-z0-9_-]{24,}(?![A-Za-z0-9_-])/g, // Heroku API token
  /\bfigd_[A-Za-z0-9_-]{32,}\b/g, // Figma personal access token
  /\bpcsk_[A-Za-z0-9_-]{32,}\b/g, // Pinecone API key
  /\brnd_[A-Za-z0-9]{24,}\b/g, // Render API key
  /\bnfp_[A-Za-z0-9]{32,}\b/g, // Netlify personal access token
  /(?<=\bAccountKey=)[A-Za-z0-9+/]{86}==/g, // Azure storage account key; the name stays
  /(?<=[?&](?:sig|X-Amz-Signature|X-Goog-Signature)=)[A-Za-z0-9%+/_-]{20,}={0,2}/gi, // pre-signed URL signature
];
// A quote opens a value only when something is directly inside it. `grep -rn
// "api_key=" src/config.js` has a space after the quote, so that quote is the
// closing quote of the shell word -- treating it as an opening one swallowed the
// rest of the command, and hiding an `rm -rf` or an upload is worse than the gap
// being fixed. The lookahead also covers `;&|)<>`, the shell separators.
const NAMED_SECRET = /((?:api[_-]?key|access[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key|secret[_-]?key|token|secret|credential|credentials|bearer|password|(?<![/\\])passwd|pwd)["']?\s*[:=]\s*)(?:"(?!\s|[;&|)<>,]+(?:\s|$|["']))([^"\r\n]{8,})(?:"|$)|'(?!\s|[;&|)<>,]+(?:\s|$|["']))([^'\r\n]{8,})(?:'|$)|((?!\[REDACTED)[^\s"'&]{8,}))/gi;
// Report keeps its own strict 8+ character name=value masking for public PR
// comments (see #318). These extend that list; they never replace it. Boundaries
// keep `bypass=` and `PASS_RATE=` readable, and the alternatives stay flat so
// long command text cannot trigger backtracking.
const EXTENDED_NAMED_SECRET = /((?<![A-Za-z0-9])(?:pass(?:phrase)?|pw|credentials?|(?:private|encryption|signing|master|hmac|jwt|secret)[_-]?key(?:[_-]?base)?)(?:\\*["'])?\s*[:=]\s*(?:\\*["'])?)(?!\[REDACTED|\$)[^\s"'&]{8,}/gi;
const JSON_NAMED_SECRET = /(\\{0,4}"(?:(?:api[_-]?key|access[_-]?key|auth[_-]?token|token|secret|password|passwd|pwd|private[_-]?key|signing[_-]?key|encryption[_-]?key|hmac[_-]?key|jwt[_-]?key|master[_-]?key|secret[_-]?key|credentials?|pass(?:phrase)?|pw))\\{0,4}"?\s*:\s*\\{0,4}"?)(?!\[REDACTED|\$)[^\s"'&\\]{8,}/gi;
// The same names as a command-line flag with a space: `--token VALUE`. A
// `$VAR` or `${VAR}` is a reference, not a secret, so it stays readable.
// `-p` and a flag that names the secret itself (`aws_secret_access_key`) count
// too: `docker login -p <pw>` and `aws configure set aws_secret_access_key <key>`
// put the value straight on the command line. A flag whose name merely starts
// with one of these (`--password-stdin`, `--token-limit`) has no value to mask.
// A value may be quoted, and its quotes may themselves be escaped one level
// (`\"pass\"`) or two (`\\"pass\\"`). A quoted value may hold spaces, so the
// quoted branch reads to the closing quote; the unquoted branch stops at a
// space. `\\*["']` matches a quote with the run in front of it, so the value
// starts at the quote at either escaping depth.
const FLAG_SECRET = /(?<=^|[\s(])((?:-{1,2}(?!-|no-|tls-secret(?:\s|$))[\w-]{0,40}?(?:api[_-]?key|access[_-]?key|access[_-]?token|auth[_-]?token|token|secret|client[_-]?secret|private[_-]?key|secret[_-]?key|credential|credentials|bearer|password|passwd|pwd))\s+)(?:\\*"(?![$./~-]|\s|[;&|)<>]+(?:\s|$|["']))([^"\r\n]{8,})\\*"?|\\*\'(?![$./~-]|\s|[;&|)<>]+(?:\s|$|["']))([^\'\r\n]{8,})\\*\'?|((?!\[REDACTED|\$|-|[./~])[^\s"\'&\\]{8,}))/gi;
// `-p` is the parents/patch flag in most tools (`mkdir -p`, `git add -p`), so a
// spaced `-p <value>` only counts where it means a password.
const STANDALONE_P = /(?<=^|[\s(])(-p\s+)(?:\\*"(?![$./~-]|\s|[;&|)<>]+(?:\s|$|["']))([^"\r\n]{8,})\\*"?|\\*\'(?![$./~-]|\s|[;&|)<>]+(?:\s|$|["']))([^\'\r\n]{8,})\\*\'?|((?!\[REDACTED|\$|-|[./~])[^\s"\'&\\]{8,}))/gi;
const PASSWORD_FLAG_CONTEXT = /\b(?:docker|podman|nerdctl|buildah)\s+login\b|\bmysql(?:dump|admin)?\b|\bmariadb\b|\bsshpass\b/i;
// `-pSECRET` glued to the flag: mysql, mariadb and sshpass only.
// The value may itself be quoted (`-p'a b c'`). This is a regular expression
// with the same groups `maskQuoted` already reads for the spaced rows -- the
// double- and single-quoted alternatives first, then the bare one -- so the
// quote is put back in the replacement instead of being dropped.
const GLUED_PASSWORD = /(?<=^|[\s(])(-p)(?:\\*"(?![$./~-]|\s|[;&|)<>]+(?:\s|$|["']))([^"\r\n]{8,})\\*"?|\\*'(?![$./~-]|\s|[;&|)<>]+(?:\s|$|["']))([^'\r\n]{8,})\\*'?|((?!\[REDACTED|\s)[^\s"'&\\]{8,}))/gi;
// `aws configure set aws_secret_access_key <key>`, and `aws_session_token`.
const AWS_CONFIG_SECRET = /(?<=(?:aws[_-]?secret[_-]?access[_-]?key|aws[_-]?session[_-]?token)\s{1,32})(?:\\*"(?![$./~-]|\s|[;&|)<>]+(?:\s|$|["']))([^"\r\n]{8,})\\*"?|\\*'(?![$./~-]|\s|[;&|)<>]+(?:\s|$|["']))([^'\r\n]{8,})\\*'?|((?!\[REDACTED|\$)[^\s"'&\\]{8,}))/gi;
// A password inside a URL: scheme://user:PASSWORD@host. The user name stays.
const URL_PASSWORD = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)(?!\[REDACTED|\$)[^\s@/]+(?:@[^\s@/?#,;&|"'<>]*)*(?=@)/gi;
// The same pair typed on the command line: `curl -u user:PASSWORD`,
// `--user`, `--proxy-user`, and the glued `curl -uuser:PASSWORD` that curl
// accepts and people type. `curl -u user` alone asks for the password and a
// `$VAR` is a reference, so both stay readable. Only curl and wget take a
// password there: `docker run -u 1000:1000` names a user and a group.
// A value may be wrapped in quotes, and those quotes may be escaped one level
// (`\"pass\"`, a JSON string) or two (`\\"pass\\"`, a shell wrapper around a
// JSON string, or tool-call arguments that are a JSON string of a JSON string).
// The old `\\?["\']` read a run of any length as one escaped quote, so with two
// backslashes the value started on a character the pattern could not consume and
// the password stayed in the report. `\\*["\']` now matches a quote together with
// the run in front of it, so the value can start at the quote at either depth.
const BASIC_AUTH = /((?:^|[\s"\'`])(?:-u(?:\s*=\s*|\s*)|--user(?:\s*=\s*|\s+|(?=["\'`])))(?:\\*["\'])?[^\s:"\'`\\]{0,128}:)(?!\\*["\']?\$)(?!\\*["\']?\[REDACTED)(?:[^\s"\'`\\]|\\+(?!\\*["\'])){1,256}/g;
const CURL_PROXY_AUTH = /((?:^|[\s"\'`])(?:-U(?:\s*=\s*|\s*)|--proxy-user(?:\s*=\s*|\s+|(?=["\'`])))(?:\\*["\'])?[^\s:"\'`\\]{0,128}:)(?!\\*["\']?\$)(?!\\*["\']?\[REDACTED)(?:[^\s"\'`\\]|\\+(?!\\*["\'])){1,256}/g;
const CURL_CERT_PASS = /((?:^|[\s"\'`])(?:-E|--cert|--proxy-cert)(?:\s*=\s*|\s*)(?:\\*["\'])?(?:[A-Za-z]:[\\/](?:[^\s:"\'`\\]|\\+(?!["'])){1,128}:|(?![A-Za-z]:[\\/])(?:[^\s:"\'`\\]|\\+(?!["'])){1,128}:))(?!\\*["\']?\$)(?!\\*["\']?\[REDACTED)(?:[^\s"\'`\\]|\\+(?!\\*["\'])){1,256}/g;
const CURL_CERT_COMMAND = /(?:^|[(\"'`]\s*)(?:(?:sudo(?:\s+-\S{1,40}){0,8}|time|env(?:\s+\w{1,40}=\S{1,80}){0,8}|xargs(?:\s+-\S{1,40}){0,8}|nohup|command|exec|nice(?:\s+-n\s+\d{1,3})?)\s+){0,4}(?:[^\s"'`(;&|]{0,200}[\/\\])?curl(?:\.exe)?(?=["']?(?:\s|$))/;
function maskCurlCertSegments(line, onMask) {
  let out = '';
  let segStart = 0;
  let q = 0;
  for (let p = 0; p <= line.length; p += 1) {
    const ch = p < line.length ? line.charCodeAt(p) : -1;
    if (p === line.length || (q === 0 && (ch === 124 || ch === 59 || ch === 38))) {
      const seg = line.slice(segStart, p);
      out += CURL_CERT_COMMAND.test(seg.trimStart()) ? seg.replace(CURL_CERT_PASS, onMask) : seg;
      if (p < line.length) out += line[p];
      segStart = p + 1;
    } else if (q === 0) {
      if (ch === 39 || ch === 34) q = ch;
      else if (ch === 92) p += 1;
    } else if (ch === q) {
      q = 0;
    } else if (q === 34 && ch === 92) {
      p += 1;
    }
  }
  return out;
}
// curl and wget may be reached through an absolute path (`/usr/bin/curl`), a
// `.exe` suffix or quotes, and through a short list of words that only wrap a
// command (`time curl`, `env FOO=1 curl`, `xargs curl`, `nohup curl`,
// `sudo -E curl`). The canonical redactor accepts the same shapes, so the two
// agree on where a `-u user:password` is a password. Both parts are bounded, so
// a long line of quotes or brackets cannot backtrack.
const AUTH_COMMAND = /(?:^|[|;&("'`]\s*)(?:(?:sudo(?:\s+-\S{1,40}){0,8}|time|nohup|command|nice(?:\s+-n\s+\d{1,3})?|env(?:\s+\w{1,40}=\S{1,80}){0,8}|xargs|ssh|exec)\s+(?:-\S{1,40}\s+)*(?:[\w.-]+(?:@[\w.-]+)?\s+)?|(?:docker|podman|nerdctl|buildah)\s+(?:exec|run|compose\s+run)\s+(?:-\S{1,40}\s+)*[\w.-]+\s+|\w{1,40}=\S{1,80}\s+){0,4}(?:[^\s"'`(;&|]{0,200}[\/\\])?(?:curl|wget|etcdctl)(?:\.exe)?(?=["']?(?:\s|$))/;
const CURL_AUTH_COMMAND = /(?:^|[|;&("'`]\s*)(?:(?:sudo(?:\s+-\S{1,40}){0,8}|time|nohup|command|nice(?:\s+-n\s+\d{1,3})?|env(?:\s+\w{1,40}=\S{1,80}){0,8}|xargs|ssh|exec)\s+(?:-\S{1,40}\s+)*(?:[\w.-]+(?:@[\w.-]+)?\s+)?|(?:docker|podman|nerdctl|buildah)\s+(?:exec|run|compose\s+run)\s+(?:-\S{1,40}\s+)*[\w.-]+\s+|\w{1,40}=\S{1,80}\s+){0,4}(?:[^\s"'`(;&|]{0,200}[\/\\])?curl(?:\.exe)?(?=["']?(?:\s|$))/;
// Canonical also masks these shapes; report sees the same command text.
// `Authorization: <scheme> credentials`. The scheme is a vendor's word -- `Bearer`,
// `Basic`, `SSWS` (Okta), `ApiKey`, `Token`, `Bot`, `AWS4-HMAC-...` -- and a
// credential may hold a colon (`Bearer key123:SECRET`).
//
// The scheme is a list and the header name has to stand on its own, because
// "any word" also matches stored source and prose:
//
//   const authorization = await getAuthorizationHeader(req);
//   authorization = new AuthorizationConfig({});
//
// both of which read as `scheme` + `credential` to an any-word rule, so the
// original text was lost. `\b` alone is not enough there -- `getAuthorization`
// ends in a word boundary -- hence the lookbehind.
const AUTH_HEADER = /((?<![\w])Authorization(?:\\*["'])?\s*[:=]\s*(?:\\*["'])?(?:Bearer|Basic|Token|Bot|Digest|Negotiate|SSWS|ApiKey|Api-Key|Splunk|AWS4-HMAC-[A-Z0-9]+|JWT|OAuth2?|HMAC)\s+(?!\[REDACTED|\$))[A-Za-z0-9._~+/=:-]{8,}/gi;
const DEDICATED_KEY_HEADER = /(\b(?:ocp-apim-subscription-key|x-functions-key)(?:\\*["'])?\s*[:=]\s*(?:\\*["'])?)(?!\[REDACTED|\$)([A-Za-z0-9._~+/=-]{16,})/gi;
// A custom header whose name ends in a credential word: `X-Webhook-Secret`,
// `X-Service-Token`, `X-Session-Key`. The prefix is bounded so a long header
// name stays linear. `x-api-key` is the one name that already ends in `-key`
// and it keeps its own rule above; the same value shape is accepted here.
const X_HEADER_SECRET = /((?<![\w-])x-[\w-]{0,40}-(?:key|token|secret)(?:\\*["'])?\s*[:=]\s*(?:\\*["'])?)(?![\[$])([A-Za-z0-9._~+/=-]{8,})/gi;
// A Cookie header's value is a `; `-separated list of pairs: mask the whole
// value. Set-Cookie keeps its first pair masked and its attributes readable.
const COOKIE_SECRET = /((?<![\w-])Cookie(?:\\*["'])?\s*:\s*(?:\\*["'])?)([^\r\n"'\\]{1,})/gi;
const SET_COOKIE_SECRET = /(\bSet-Cookie(?:\\*["'])?\s*:\s*(?:\\*["'])?[^=;\s"'\\]+=)([^;\r\n"'\\]{1,})/gi;
const REDIS_AUTH = /(?<=\bredis-cli\s{1,32}-a\s{1,32}\\?["']?)(?!\[REDACTED|\$|-)(?:[^\s"'&\\]|\\(?!["'])){8,}/gi;
const AZURE_ACCOUNT_KEY = /(?<=--account-key\s{1,32}\\?["']?)(?!\[REDACTED|\$|-)(?:[^\s"'&\\]|\\(?!["'])){8,}/gi;
const OPENSSL_PASS = /(\bopenssl\s+\S+\s+-pass\s+pass:)(?!\[REDACTED|\$)(?:[^\s"'&\\]|\\(?!["'])){8,}/gi;
const OPENSSL_PASS_FLAG = /(\bopenssl\s+\S+\s+-pass\s+)(?!\[REDACTED|\$|-)(?:[^\s"'&\\]|\\(?!["'])){8,}/gi;
// `openssl enc -k PASSWORD` and `-K HEX` take the key itself, after the
// subcommand and any other flags. Those flags take values of their own
// (`-in f -out f.enc`), so a flag word and an optional value are both stepped
// over. `-kfile` is a file and a `$KEY` a reference, and the key may be quoted
// (`-k "correct horse"` reads to its closing quote).
const OPENSSL_KEY = /(\bopenssl\s+enc\b(?:[ \t]+-[A-Za-z][A-Za-z0-9:._-]{0,40}(?:[ \t]+(?!-)[^\s"'&]{1,200})?)*[ \t]+-[kK][ \t]+)(?:\\"((?:[^"\\\r\n]|\\(?!["'])){6,})\\"|"(?:([^"\r\n]{6,}))"|'([^'\r\n]{6,})'|((?!\[REDACTED|\$)(?:[^\s"'&\\]|\\(?!["'])){6,}))/gi;
// Samba carries the password inside the operand: `-U user%password`, and
// `--user=user%password`. The user stays, the part after `%` is the secret.
// Scoped to Samba's programs and case-sensitive: `-u`/`--user` mean something
// else everywhere else (`date -u +%Y-%m-%dT%H:%M:%SZ`), so those stay.
const SMB_PASSWORD = /((?:^|[\s(])(?:smbclient|rpcclient|smbcacls|smbget|smbtree|smbstatus)\b[^\n;&|]*?(?<![\w-])(?:-U|--user)(?:=|\s+)[^\s%:]*%)(?!\[REDACTED|\$)(?:[^\s"'&\\]|\\(?!["'])){6,}/g;
// Flags that write a secret without naming one: a registry's `_authToken`
// (`npm config set //registry.npmjs.org/:_authToken <token>`) and the value
// `gh secret`/`gh variable set` and `redis-cli --pass` take. The stored trace
// keeps a per-command rule for each (proxy/redact.mjs); the report had none,
// so these reached public pull-request comments. Both are anchored on a
// command boundary and stop at the next one, so a `-a` or a later command's
// flag is not masked with them. `--body-file`, `--notes-file` and a `$VAR`
// take no secret and stay readable.
const REGISTRY_AUTH_TOKEN = /((?:^|[;&|]\s*)(?:sudo\s+)?(?:npm|pnpm|yarn)\s+(?:config\s+)?set\b[^\n;&|]*?(?:_authToken|\._auth)\s+\\?["']?)(?!\[REDACTED|\$)(?:[^\s"'&;|`\\]|\\(?!["'])){8,}/gim;
const CLI_SECRET_VALUE = /((?:^|[;&|]\s*)(?:sudo\s+)?(?:gh(?:\s+-(?:R|r)\s+\S+|\s+--repo(?:=\S+|\s+\S+))?\s+(?:secret|variable)\s+set|redis-cli)\b[^\n;&|]*?\s(?:--body|--pass|-a)(?:=|\s)\s*\\?["']?)(?!\[REDACTED|\$)(?:[^\s"'&;|`\\]|\\(?!["'])){8,}/gim;
const URL_TOKEN_USER = /(\b[a-z][a-z0-9+.-]*:\/\/)(?!\[REDACTED|\$)[^\s:/@]{8,}(?=@)/gi;
const URL_EMPTY_USER = /(\b[a-z][a-z0-9+.-]*:\/\/:)(?!\[REDACTED|\$)[^\s@/]+(?:@[^\s@/?#,;&|"'<>]*)*(?=@)/gi;
// `gpg --passphrase VALUE`, `ssh-keygen -N VALUE` (the passphrase of the key it
// writes), and `htpasswd -b FILE USER VALUE`, where the password is an operand
// rather than a flag's value. A `--passphrase-file`, an empty `-N ""` and a
// `$VAR` take no secret.
// Anchored on the program it belongs to and case-sensitive: `-N` is a
// passphrase for ssh-keygen only (`ssh -N` keeps the session, `curl -N` turns
// off buffering, `git -N` is a diff flag) and `--passphrase` is gpg's. A
// `--passphrase-file`, an empty `-N ""` and a `$VAR` take no secret.
const PASSPHRASE_FLAG = /((?<=^|[\s(])(?:(?:gpg|gpg2)\b[^\n;&|]*?--passphrase|ssh-keygen\b[^\n;&|]*?-N)(?:=|\s+))(?:\\"((?:[^"\\\r\n]|\\(?!["'])){8,})\\"|"(?:([^"\r\n]{8,}))"|'([^'\r\n]{8,})'|((?!\[REDACTED|\$|-)(?:[^\s"'&\\]|\\(?!["'])){8,}))/g;
const PASSPHRASE_CONTEXT = /(?:^|[\s(])(?:gpg2?|ssh-keygen)\b/;
// `-b` is the flag read to its end: `[A-Za-z]*b[A-Za-z]*` also matched `-B`,
// which is bcrypt and takes no password, so `htpasswd -c -B file deployuser`
// masked the user name. `-bc`/`-nb` still match, `-B` and `-C` do not.
const HTPASSWD_PASSWORD = /((?<=^|[\s(])htpasswd\b(?:\s+-[A-Za-z]+)*\s+-[A-Za-z]*b[A-Za-z]*\s+(?:[^\s"'&]+\s+)?[^\s"'&]+\s+\\?["']?)(?!\[REDACTED|\$)(?:[^\s"'&\\]|\\(?!["'])){8,}/g;
// `http -a user:password` and `ab -A user:password`: the user stays readable.
// Anchored on the program that owns the flag and stopping at the next `;`,
// `&&` or `|`, because `-a` is another flag everywhere else -- `docker cp -a`
// and `rsync -a` name a path, and a `curl` later on the same line must not
// make them look like a credential. The separator before the flag is part of
// the captured prefix so it is put back; without that `http -a me:pw` came
// out as `http-a me:[REDACTED]`.
// The program name is followed by whitespace: `https` also matches a URL, so
// `curl https://api.internal -A scraper:2.1` looked like httpie's `-a` and
// masked the agent's version, which is evidence. `http -a` still matches.
const TOOL_BASIC_AUTH = /((?:^|[\s(])(?:https?|ab)[ \t]+[^\n;&|]*?(?<![\w-])(?:-a|--auth|-A)[ \t]+(?:\\?["'])?(?:(?:[^\s:"'@\\]|\\(?!["'])){1,128}:))(?![\\]?["']?\[REDACTED)(?:[^\s"'`\\]|\\(?!["'`])){1,256}/g;
// Only where the flag means a credential: `http -a`/`--auth`, `ab -A`,
// `smbclient -U`, `redis-cli -a`.
const TOOL_AUTH_CONTEXT = /(?:^|[\s(])(?:https?|ab|smbclient|rpcclient|smbcacls|smbget|redis-cli)\b/;
// `http -a <token>` with no `user:` prefix: the whole operand is the credential.
// Gated on a generated-looking value (`http -a login POST …` stays readable) and
// on the httpie/ab programs only, because `-a` means a path nearly everywhere else.
const TOOL_BARE_AUTH = /((?:^|[\s(])(?:https?|ab)[ \t]+[^\n;&|]*?(?<![\w-])(?:-a|--auth|-A)[ \t]+(?:\\?["'])?)(?![\\]?["']?\[REDACTED)([A-Za-z0-9._~+/=:-]{12,})(?=[\s"'`;&|]|$)/g;
// `curl -b "session=…"` / `--cookie "session=…"` sends a cookie without a
// header name. A cookie list may hold spaces (`-b "theme=dark; session=…"`),
// so the quoted form is read to its closing quote and the unquoted form ends
// at the first space. Both must hold a `name=value` pair: `-b cookies.txt` is
// a file and `-b "/tmp/cookiejar"` is a path. Case-sensitive and anchored on
// the `curl` command itself, ending at an unquoted `;`, `&&` or `|`, so another
// program's `-b` (`git checkout -b`, `grep -B`) on the same line stays. Those
// characters are common *inside* a header value or a URL, so a quoted string is
// stepped over as one unit and a `\` continuation before the flag is a single
// step; without that the command looked finished and the cookie stayed.
const CURL_COOKIE = /(\bcurl(?:\.exe)?\b(?:\\[\s\S]|"[^"\r\n]*"|'[^'\r\n]*'|[^\\\r\n;&|"'])*?(?<![\w-])(?:-b|--cookie)(?:=|\s+))(?:\\"((?:[^"\\\r\n]|\\(?!["'])){6,})\\"|"(?:([^"\r\n]{6,}))"|'([^'\r\n]{6,})'|([^\s"'&\\]*=[^\s"'&\\]{1,200}))/g;
// Cloud secret stores write with a flag whose name says "value":
// `az keyvault secret set --value`, `aws ssm put-parameter --value`,
// `aws secretsmanager create-secret --secret-string`. The subcommand is what
// makes the value a secret; a read (`get-parameter`, `secret show`) and a
// `--with-decryption` leave it readable.
const CLOUD_SECRET_WRITE = /\b(?:keyvault\s+secret\s+set|ssm\s+put-parameter|secretsmanager\s+(?:create|put)-secret)\b/i;
// A quoted value reads to its closing quote, so `--value "correct horse
// battery"` is masked whole and not just to the first space; an unquoted one
// stops at the next space, a flag, a redirect or the next command.
const CLOUD_SECRET_VALUE = /((?<=^|[\s(])(?:--value|--secret-string)(?:=|\s)\s*)(?:\\"((?:[^"\\\r\n]|\\(?!["'])){6,})\\"|"(?:([^"\r\n]{6,}))"|'([^'\r\n]{6,})'|((?!\[REDACTED|--|\$|@|fileb?:\/\/)(?:[^\s"'&;|<>\\]|\\(?!["'])){6,}))/gi;
// `dotnet user-secrets set KEY VALUE`: the key names a setting, not a secret,
// so the value after it is missed by the name-based rule.
// The key is exactly one word and the value is the next, so a `--project`
// after the value cannot shift the mask onto the flag. A quoted value reads
// to its closing quote.
// The options come first just as often (`set --project ./src/Api KEY VALUE`),
// so the key is looked for past any number of `--flag value` / `--flag=value`
// pairs. Without that the path was masked and the value stayed in the comment.
// `-{1,2}\w[\w-]*` and not `--?[\w-]+`: the latter matches `--name` two ways,
// so a line that never resolves to a value doubles in cost per option (7 ms at
// 36 options, 119 ms at 44 -- a report must not be a way to stall the CLI).
// A valueless flag (`-v`, `--verbose`) must not eat the key, so the options
// that take a value are named and the rest may only stand alone.
const USER_SECRETS_FLAGS_WITH_VALUE = /^(?:--?project|--?p|--?id|--?configfile|--?sdk|--?runtime)$/;
const USER_SECRETS_VALUE = /((?<=\bdotnet\s+user-secrets\s+set\s)(?:(?:-{1,2}(?!(?:v|verbose|h|help)(?![\w-]))\w[\w-]*)(?:=(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"'&]+)|[ \t]+(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"'&]+))[ \t]+|--?(?:v|verbose|h|help)[ \t]+)*(?!-)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"'&]+)[ \t]+)(?:"([^"\r\n]{8,})"?|'([^'\r\n]{8,})'?|((?!\[REDACTED|\$)[^\s"'&;|<>]{8,}))/gi;

/** The text with anything that looks like a secret replaced, and how many were. */
// Reuse the trace redactor's credential-file and (proxy) Digest response rules so
// report output and stored traces mask the same values.
const CREDENTIAL_FILE_RULES = DEFAULT_RULES
  .filter((rule) => ['netrc_password', 'pgpass_password', 'docker_auth', 'xml_password', 'digest_authorization', 'private_key'].includes(rule.type) && rule.group)
  .map((rule) => ({ ...rule, pattern: new RegExp(rule.pattern.source, rule.pattern.flags.includes('d') ? rule.pattern.flags : `${rule.pattern.flags}d`) }));

/** Masks a rule's capture group, the way the trace redactor applies it. */
function maskRuleGroup(text, { pattern, group, test }, bump) {
  pattern.lastIndex = 0;
  let out = '';
  let cursor = 0;
  for (let m; (m = pattern.exec(text)) !== null;) {
    if (m[0].length === 0) { pattern.lastIndex += 1; continue; }
    const span = m.indices?.[group];
    const secret = m[group];
    if (!secret || !span || secret.startsWith('[REDACTED') || (test && !test(secret))) continue;
    bump();
    out += text.slice(cursor, span[0]) + '[REDACTED]';
    cursor = span[1];
  }
  return cursor > 0 ? out + text.slice(cursor) : text;
}

export function redactSecrets(text) {
  let count = 0;
  const out = withLineContinuations(String(text ?? ''), (normalized) => {
    const res = redactSecretsSingleLine(normalized);
    count = res.count;
    return res.text;
  });
  return { text: out, count };
}

function redactSecretsSingleLine(input) {
  let count = 0;
  let out = redactCommandSecrets(input, () => { count += 1; }, '[REDACTED]');
  for (const pattern of SECRETS) out = out.replace(pattern, () => { count += 1; return '[REDACTED]'; });
  // A variable reference is not a secret. The test is the *shape of the name*,
  // not the case of its first letter: `$db_password`, `$DB_PASS` and `${db_pass}`
  // are all references, while `$uperS3cretPw9` is a literal password that happens
  // to start with `$` -- mixed case, and the existing `PASSWORD=$uperS3cretPw9`
  // test pins that it must still mask. So a reference is a name that is all upper
  // case or all lower case, and nothing else.
  const ENV_REF = /^\$\{?(?:[A-Z_][A-Z0-9_]*|[a-z_][a-z0-9_]*)\}?$/;
  const PLACEHOLDER_VAL = /^(?:your[_-]?token(?:[_-]?here(?:[_-]?please)?)?|example|placeholder|changeme)$/i;
  // The bare branch refuses a value that starts with `-`, `.`, `/` or `~`. The
  // quoted branches had no such guard, so `--token "./token.txt"` was masked
  // while main left it readable -- a path is not a secret.
  const PATH_VAL = /^(?:[-./~]|\w+\.\w+$)/;
  const maskQuoted = (match, prefix, dbl, sgl, bare) => {
    const val = dbl ?? sgl ?? bare;
    if (!val || /^\[REDACTED/i.test(val) || ENV_REF.test(val) || PLACEHOLDER_VAL.test(val)) return match;
    // The guards the bare branch applies through its lookahead. A quoted path or
    // variable is as readable as a bare one, so they belong here too.
    if (dbl != null || sgl != null) {
      if (PATH_VAL.test(val) && !/\s/.test(val)) return match;
    }
    count += 1;
    if (dbl != null) return match.endsWith('"') ? `${prefix}"[REDACTED]"` : `${prefix}"[REDACTED]`;
    if (sgl != null) return match.endsWith("'") ? `${prefix}'[REDACTED]'` : `${prefix}'[REDACTED]`;
    return `${prefix}[REDACTED]`;
  };
  for (const rule of CREDENTIAL_FILE_RULES) out = maskRuleGroup(out, rule, () => { count += 1; });
  out = out.replace(NAMED_SECRET, (match, name, dbl, sgl, bare) => {
    const val = dbl ?? sgl ?? bare;
    if (!val || /^\[REDACTED/i.test(val) || ENV_REF.test(val) || PLACEHOLDER_VAL.test(val)) return match;
    count += 1;
    if (dbl != null) return match.endsWith('"') ? `${name}"[REDACTED]"` : `${name}"[REDACTED]`;
    if (sgl != null) return match.endsWith("'") ? `${name}'[REDACTED]'` : `${name}'[REDACTED]`;
    return `${name}[REDACTED]`;
  });
  out = out.replace(FLAG_SECRET, maskQuoted);
  // Only where `-p` means a password, so `mkdir -p src/components` and
  // `git add -p src/index.ts` stay readable.
  if (PASSWORD_FLAG_CONTEXT.test(out)) {
    out = out.replace(STANDALONE_P, maskQuoted);
    out = out.replace(GLUED_PASSWORD, maskQuoted);
  }
  out = out.replace(AWS_CONFIG_SECRET, (match, dbl, sgl, bare) => {
    const val = dbl ?? sgl ?? bare;
    if (!val || /^\[REDACTED/i.test(val) || ENV_REF.test(val)) return match;
    count += 1;
    return '[REDACTED]';
  });
  out = out.replace(URL_PASSWORD, (_, prefix) => { count += 1; return `${prefix}[REDACTED]`; });
  out = out.replace(OPENSSL_PASS_FLAG, (_, prefix) => { count += 1; return `${prefix}[REDACTED]`; });
  out = out.replace(REGISTRY_AUTH_TOKEN, (_, prefix) => { count += 1; return `${prefix}[REDACTED]`; });
  out = out.replace(CLI_SECRET_VALUE, (_, prefix) => { count += 1; return `${prefix}[REDACTED]`; });
  out = out.replace(OPENSSL_PASS, (_, prefix) => { count += 1; return `${prefix}[REDACTED]`; });
  out = out.replace(OPENSSL_KEY, (match, prefix, escDouble, double, single, bare) => {
    const value = escDouble ?? double ?? single ?? bare;
    if (!value) return match;
    count += 1;
    return `${prefix}[REDACTED]`;
  });
  if (CLOUD_SECRET_WRITE.test(out)) {
    out = out.replace(CLOUD_SECRET_VALUE, (match, prefix, escDouble, double, single, bare) => {
      const value = escDouble ?? double ?? single ?? bare;
      // A reference, a file operand or a flag is not the secret itself.
      if (!value || /^[\[\]$@]/.test(value)) return match;
      count += 1;
      return `${prefix}[REDACTED]`;
    });
  }
  out = out.replace(USER_SECRETS_VALUE, (match, prefix, double, single, bare) => {
    const value = double ?? single ?? bare;
    if (!value) return match;
    count += 1;
    return `${prefix}[REDACTED]`;
  });
  out = out.replace(SMB_PASSWORD, (_, prefix) => { count += 1; return `${prefix}[REDACTED]`; });
  out = out.replace(CURL_COOKIE, (match, prefix, escDouble, double, single, bare) => {
    const value = escDouble ?? double ?? single ?? bare ?? '';
    // The quoted forms carry a path too, so the `=` test is what separates a
    // cookie from a jar; a `$VAR` is a reference.
    if (!/[^=\s;]=[^=\s;]/.test(value)) return match;
    if (value.endsWith('.txt') || value.endsWith('.jar')) return match;
    if (value[0] === '$' || value.startsWith('[REDACTED')) return match;
    count += 1;
    return `${prefix}[REDACTED]`;
  });
  out = out.replace(EXTENDED_NAMED_SECRET, (_, name) => { count += 1; return `${name}[REDACTED]`; });
  out = out.replace(JSON_NAMED_SECRET, (_, name) => { count += 1; return `${name}[REDACTED]`; });
  out = out.replace(AUTH_HEADER, (_, prefix) => { count += 1; return `${prefix}[REDACTED]`; });
  out = out.replace(DEDICATED_KEY_HEADER, (_, prefix) => { count += 1; return `${prefix}[REDACTED]`; });
  out = out.replace(X_HEADER_SECRET, (match, prefix, value) => {
    if (!value || /^\[REDACTED/i.test(value) || ENV_REF.test(value) || PLACEHOLDER_VAL.test(value) || !looksLikeSecretValue(value)) return match;
    count += 1;
    return `${prefix}[REDACTED]`;
  });
  // A bare token after httpie's `-a`, where TOOL_BASIC_AUTH's mandatory `user:`
  // prefix does not apply.
  if (TOOL_AUTH_CONTEXT.test(out)) {
    out = out.replace(TOOL_BARE_AUTH, (match, prefix, value) => {
      if (!looksLikeSecretValue(value, { minLength: 12, minEntropy: 3 })) return match;
      count += 1;
      return `${prefix}[REDACTED]`;
    });
  }
  if (PASSPHRASE_CONTEXT.test(out)) {
    out = out.replace(PASSPHRASE_FLAG, (match, prefix, escDouble, double, single, bare) => {
      // `--passphrase=`/= takes its value gluid to the flag and may quote it;
      // a value with a space reads to its closing quote.
      const value = escDouble ?? double ?? single ?? bare;
      if (!value) return match;
      // A quoted `"$GPG_PASS"` is a shell reference, not the passphrase.
      if (/^"?\$/.test(value.trim())) return match;
      count += 1;
      return `${prefix}[REDACTED]`;
    });
  }
  out = out.replace(HTPASSWD_PASSWORD, (_, prefix) => { count += 1; return `${prefix}[REDACTED]`; });
  if (TOOL_AUTH_CONTEXT.test(out)) {
    out = out.replace(TOOL_BASIC_AUTH, (_, prefix) => { count += 1; return `${prefix}[REDACTED]`; });
  }
  out = out.replace(COOKIE_SECRET, (match, prefix, value) => {
    if (/\[REDACTED/.test(value) || !/[^=\s;]=[^=\s;]/.test(value)) return match;
    count += 1;
    return `${prefix}[REDACTED]`;
  });
  out = out.replace(SET_COOKIE_SECRET, (match, prefix) => {
    if (/\[REDACTED/.test(match)) return match;
    count += 1;
    return `${prefix}[REDACTED]`;
  });
  out = out.replace(REDIS_AUTH, () => { count += 1; return '[REDACTED]'; });
  out = out.replace(AZURE_ACCOUNT_KEY, () => { count += 1; return '[REDACTED]'; });
  out = out.replace(URL_TOKEN_USER, (_, prefix) => { count += 1; return `${prefix}[REDACTED]`; });
  out = out.replace(URL_EMPTY_USER, (_, prefix) => { count += 1; return `${prefix}[REDACTED]`; });
  for (const line of out.split('\n')) {
    let masked = line;
    if (AUTH_COMMAND.test(line)) {
      masked = masked.replace(BASIC_AUTH, (full, prefix, offset) => {
        const lineStart = masked.lastIndexOf('\n', offset) + 1;
        if (isContainerUserFlag(masked.slice(lineStart, offset))) return full;
        count += 1;
        return `${prefix}[REDACTED]`;
      });
    }
    if (CURL_AUTH_COMMAND.test(line)) {
      masked = masked.replace(CURL_PROXY_AUTH, (_, prefix) => {
        count += 1;
        return `${prefix}[REDACTED]`;
      });
    }
    if (line.includes('curl')) {
      masked = maskCurlCertSegments(masked, (_, prefix) => { count += 1; return `${prefix}[REDACTED]`; });
    }
    // `masked` is built from the command text, so it can contain `$&`, `` $` ``,
    // `$'` or `$$`. Passed as a string, `.replace` expands those: `$&` puts the
    // whole unmasked line -- password included -- back after the masked one.
    // A function replacement is used verbatim.
    if (masked !== line) out = out.replace(line, () => masked);
  }
  out = redactStdinSecrets(out, () => { count += 1; }, '[REDACTED]');
  return { text: out, count };
}
// Text inside an HTML <code> tag is still read as Markdown on GitHub, so
// `__init__.py` turned bold, `2*3*4` italic, a backtick opened a second code
// span and `[text](url)` became a link. Characters that could do that become
// entities. An `_` between two letters or digits (`id_rsa`, `my_file.py`)
// never starts emphasis, so it stays as it is and the raw comment stays
// readable. A `](` is enough to stop a link, so `[REDACTED]` stays too. Pipes
// are escaped so they can't end a table cell. Callers redact before this, so
// the escaping can't hide a secret from the patterns.
const ENTITY = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '|': '&#124;', '`': '&#96;', '\\': '&#92;', '*': '&#42;', '_': '&#95;', '~': '&#126;' };
const WORD = /[\p{L}\p{N}]/u;
const cell = (text) => {
  const escaped = text.replace(/[&<>|`\\*_~]|\]\(/g, (match, offset) => {
    if (match === '](') return ']&#40;';
    if (match === '_' && WORD.test(text[offset - 1] ?? '') && WORD.test(text[offset + 1] ?? '')) return match;
    return ENTITY[match];
  });
  return `<code>${escaped}</code>`;
};

function outcome(call) {
  if (typeof call.exit_code === 'number') return { label: call.exit_code === 0 ? '✅ 0' : `❌ ${call.exit_code}`, failed: call.exit_code !== 0 };
  if (call.status === 'failed' || call.error) return { label: '❌ failed', failed: true };
  if (!call.verified) return { label: '⚪ not seen', failed: false };
  return { label: '✅ ran', failed: false };
}

/** Each file's change from the run's start to its end. Every snapshot lists
 * changes since the previous one (worker/sandbox/claude-hook.mjs), so the
 * statuses are combined as the dashboard does (dashboard/app/changes-data.ts):
 * created then edited stays added, created then deleted is left out, deleted
 * then recreated is an edit. Line counts are the net diff: one step's own
 * counts; for a file absent at the start (or at the end) its whole content,
 * which the per-step counts add up to. Otherwise they are unknown: summing an
 * existing file's steps would count an edit and its undo twice, and a gap in
 * the snapshot chain (one snapshot's parent is not the previous one) means
 * changes in between were not seen. A snapshot listed twice counts once. */
export function netFileChanges(calls, { includeUnsnapshotted = true } = {}) {
  const seen = new Map();
  const unsnapshotted = new Set();
  const applied = new Set();
  let previous;
  let chained = true;
  for (const c of calls) {
    const snapshot = c.snapshot;
    if (snapshot?.commit) {
      if (applied.has(snapshot.commit) && snapshot.changes?.length) continue;
      applied.add(snapshot.commit);
      if (previous !== undefined && (snapshot.parent ?? null) !== previous) chained = false;
      previous = snapshot.commit;
    }
    for (const change of snapshot?.changes ?? []) {
      if (typeof change?.path !== 'string') continue;
      unsnapshotted.delete(change.path);
      const status = change.status ?? null;
      const known = change.added != null && change.removed != null;
      const found = seen.get(change.path) ?? { created: status === 'A', status, added: 0, removed: 0, known: true, steps: 0 };
      found.status = found.created ? (status === 'D' ? 'D' : 'A') : (status === 'A' && found.steps ? 'M' : status);
      found.known &&= known;
      if (known) { found.added += change.added; found.removed += change.removed; }
      found.steps += 1;
      found.last = change;
      seen.set(change.path, found);
    }
    if (includeUnsnapshotted && c.kind === 'file' && WRITE_TOOLS.test(c.name || '') && c.category !== 'read' && c.succeeded !== false && typeof c.proposed === 'string' && !seen.has(c.proposed)) unsnapshotted.add(c.proposed);
  }
  const files = new Map();
  for (const [path, f] of seen) {
    if (f.created && f.status === 'D') continue;
    let added = null;
    let removed = null;
    if (f.steps === 1) ({ added = null, removed = null } = f.last);
    else if (chained && f.known && f.status === 'A' && f.added >= f.removed) { added = f.added - f.removed; removed = 0; }
    else if (chained && f.known && f.status === 'D' && f.removed >= f.added) { added = 0; removed = f.removed - f.added; }
    files.set(path, { status: f.status, added, removed, steps: f.steps });
  }
  if (includeUnsnapshotted) for (const path of unsnapshotted) if (!files.has(path)) files.set(path, { status: null });
  return files;
}

/**
 * The destinations the sandbox firewall actually refused (`call.egress_refused`
 * from `proxy/trace-view.mjs`). `call.egress_violations` are non-enforced
 * policy matches (`enforced: false`), so they are not reported as blocked.
 */
function collectEgressViolations(calls) {
  const byDest = new Map();
  for (const call of calls) {
    for (const dest of call.egress_refused ?? []) {
      if (typeof dest !== 'string' || !dest || byDest.has(dest)) continue;
      byDest.set(dest, { action: 'refused', subject: dest, call: call.name ?? null });
    }
  }
  return [...byDest.values()];
}

/** What the comment says, worked out from a trace (proxy/trace-view.mjs). */
export function summarize(trace) {
  const calls = trace.callVerifications ?? [];
  const commands = calls.filter((c) => c.kind === 'command' && c.proposed).map((c) => ({ text: c.proposed, ...outcome(c) }));
  const files = netFileChanges(calls);
  const fileViolations = [];
  const seenViolations = new Set();
  for (const c of calls) {
    for (const violation of c.file_violations ?? []) {
      if (!violation || (violation.action !== 'warn' && violation.action !== 'deny')) continue;
      const key = `${violation.action}\0${violation.canonical_path ?? violation.path}\0${violation.rule ?? ''}`;
      if (seenViolations.has(key)) continue;
      seenViolations.add(key);
      fileViolations.push({ ...violation, call: c.name ?? null });
    }
  }
  // What the agent read that was talking to it (proxy/injection-check.mjs):
  // the dashboard, the HTML, JSON and Markdown exports all show these signs;
  // the comment only says how many results carried them and which ways they
  // tried to steer the agent, never the text itself.
  const injection = [];
  let injectionEvents = 0;
  for (const event of trace.events ?? []) {
    if (!Array.isArray(event?.injection) || !event.injection.length) continue;
    injectionEvents += 1;
    for (const sign of event.injection) {
      const label = typeof sign?.label === 'string' && sign.label ? sign.label
        : typeof sign?.type === 'string' && sign.type ? sign.type : null;
      if (!label) continue;
      const count = Number.isFinite(sign?.count) && sign.count > 0 ? sign.count : 1;
      const found = injection.find((entry) => entry.label === label);
      if (found) found.count += count;
      else injection.push({ label, count });
    }
  }
  let cost = null;
  let costKnown = 0;
  for (const r of trace.requests ?? []) if (r.cost != null) { cost = (cost ?? 0) + r.cost; costKnown += 1; }
  return {
    commands,
    failed: commands.filter((c) => c.failed).length,
    files: [...files].map(([path, info]) => ({ path, ...info })),
    fileViolations,
    policyWarnings: fileViolations.filter((v) => v.action === 'warn').length,
    policyDenies: fileViolations.filter((v) => v.action === 'deny').length,
    // A refused connection is a policy violation too, and it was invisible: the
    // comment showed a run with no file violations and said nothing about the
    // egress the sandbox denied or blocked.
    egressViolations: collectEgressViolations(calls),
    // What the agent said it did that the evidence does not back
    // (src/claim-warnings.mjs): the exports and the dashboard already show
    // these; the pull-request comment is where a reviewer reads the run.
    claims: claimWarnings(trace),
    injectionEvents,
    injection,
    cost,
    costKnown,
    requestCount: (trace.requests ?? []).length,
  };
}

/** The comment's Markdown, secrets already removed. `link`: {url, expires} or null. */
export function formatReport(trace, { link = null, linkNote = null } = {}) {
  const { commands, failed, files, fileViolations, egressViolations, policyWarnings, policyDenies, claims, injectionEvents, injection, cost, costKnown, requestCount } = summarize(trace);
  let secretCount = 0;
  const redact = (value) => {
    const res = redactSecrets(value);
    secretCount += res.count;
    return res.text;
  };
  const lines = [MARKER, '### RayTrace run report', ''];
  const costLabel = cost == null ? 'unknown' : `$${cost.toFixed(4)}${costKnown < requestCount ? ` (partial: ${costKnown}/${requestCount} requests)` : ''}`;
  lines.push(`**Status:** ${trace.status ?? 'unknown'} · **Model:** ${trace.model ?? 'unknown'} · **Cost:** ${costLabel}`);
  lines.push(`**Commands:** ${commands.length} · **Failed:** ${failed} · **Files changed:** ${files.length}`);
  if (injectionEvents) {
    const safeLabel = (label) => oneLine(redact(label), 100)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\|/g, '&#124;');
    const detail = injection.map((sign) => `${safeLabel(sign.label)}${sign.count > 1 ? ` ×${sign.count}` : ''}`).join(' · ');
    lines.push(`**Prompt injection:** ${injectionEvents} tool result${injectionEvents === 1 ? '' : 's'} tried to steer the agent${detail ? ` — ${detail}` : ''}`);
  }
  lines.push('');
  if (commands.length) {
    lines.push('| Exit | Command |', '| --- | --- |');
    // Failures first: they are what a reviewer needs.
    const ordered = [...commands.filter((c) => c.failed), ...commands.filter((c) => !c.failed)];
    for (const c of ordered.slice(0, MAX_COMMANDS)) {
      // Keep command boundaries and quoted newlines visible inside a single Markdown row.
      const command = redact(c.text).replace(/\r?\n/g, '␊');
      lines.push(`| ${c.label} | ${cell(oneLine(command, COMMAND_CHARS))} |`);
    }
    if (commands.length > MAX_COMMANDS) lines.push('', `…and ${commands.length - MAX_COMMANDS} more commands.`);
    lines.push('');
  } else lines.push('No commands were run.', '');
  // The agent's claims the evidence does not back. The exact summaries the
  // exports and the dashboard use, so the comment cannot disagree with them.
  if (claims.length) {
    lines.push(`**Claims that didn't check out:** ${claims.length}`, '');
    for (const c of claims.slice(0, MAX_CLAIMS)) lines.push(`- ${cell(oneLine(redact(c.summary), COMMAND_CHARS))}`);
    if (claims.length > MAX_CLAIMS) lines.push(`- …and ${claims.length - MAX_CLAIMS} more`);
    lines.push('');
  }
  if (files.length) {
    lines.push(`<details><summary>Files changed (${files.length})</summary>`, '');
    for (const f of files.slice(0, MAX_FILES)) {
      const size = f.added != null || f.removed != null ? ` +${f.added ?? 0} −${f.removed ?? 0}`
        : f.steps > 1 ? ` (changed in ${f.steps} steps; net lines not known)` : '';
      lines.push(`- ${cell(oneLine(redact(f.path), 200))}${f.status ? ` ${f.status}` : ''}${size}`);
    }
    if (files.length > MAX_FILES) lines.push(`- …and ${files.length - MAX_FILES} more`);
    lines.push('', '</details>', '');
  }
  if (egressViolations.length) {
    lines.push(`**Egress policy:** ${egressViolations.length} refused connection${egressViolations.length === 1 ? '' : 's'}`, '');
    lines.push(`<details><summary>Refused connections (${egressViolations.length})</summary>`, '');
    for (const violation of egressViolations.slice(0, MAX_VIOLATIONS)) {
      lines.push(`- ⛔ ${violation.action} ${cell(oneLine(redact(violation.subject), 200))}`);
    }
    if (egressViolations.length > MAX_VIOLATIONS) lines.push(`- …and ${egressViolations.length - MAX_VIOLATIONS} more`);
    lines.push('', '</details>', '');
  }
  if (fileViolations.length) {
    const counts = [
      policyWarnings ? `${policyWarnings} warning${policyWarnings === 1 ? '' : 's'}` : '',
      policyDenies ? `${policyDenies} denied` : '',
    ].filter(Boolean).join(' · ');
    lines.push(`**File policy:** ${counts}`, '');
    lines.push(`<details><summary>File access violations (${fileViolations.length})</summary>`, '');
    for (const violation of fileViolations.slice(0, MAX_VIOLATIONS)) {
      const rule = violation.rule ? ` — matched ${cell(oneLine(redact(violation.rule), 120))}` : '';
      const operation = violation.operation ? ` (${oneLine(violation.operation, 20)})` : '';
      lines.push(`- ${violation.action === 'deny' ? '⛔' : '⚠'} ${violation.action} ${cell(oneLine(redact(violation.path), 200))}${operation}${rule}`);
    }
    if (fileViolations.length > MAX_VIOLATIONS) lines.push(`- …and ${fileViolations.length - MAX_VIOLATIONS} more`);
    lines.push('', '</details>', '');
  }
  if (link) {
    const expires = link.expires ? ` (the link expires ${new Date(link.expires * 1000).toISOString().replace('T', ' ').slice(0, 16)} UTC)` : '';
    lines.push(`[Open this run in RayTrace](${link.url})${expires}`, '');
  } else if (linkNote) lines.push(`_${redact(linkNote)}_`, '');
  lines.push(`<sub>Trace \`${oneLine(trace.id, 80).replace(/`/g, '')}\` · recorded by RayTrace: commands as the agent ran them, exit codes as the sandbox saw them.</sub>`);
  const text = lines.join('\n');
  return secretCount ? `${text}\n\n_${secretCount} value${secretCount === 1 ? '' : 's'} that looked like secrets ${secretCount === 1 ? 'was' : 'were'} hidden._` : text;
}

async function localTrace(traceId) {
  if (!existsSync(paths.database)) return null;
  const { openEvidenceStore } = await import('../proxy/evidence-store.mjs');
  const { readTraces } = await import('../proxy/trace-view.mjs');
  const { localPolicyResolver } = await import('./traces.mjs');
  const store = openEvidenceStore(paths.database, { readOnly: true });
  try {
    return (await readTraces(store, {
      turnId: traceId, includeHistory: true, evidence: true,
      policyForSandbox: localPolicyResolver(),
    }))[0] ?? null;
  } finally { store.close(); }
}

async function cloudTrace(traceId, sandbox, api) {
  const data = await api('GET', `/v1/evidence/traces?sandbox=${sandbox}&scope=history&evidence=1`);
  return (data.traces ?? []).find((t) => t.id === traceId) ?? null;
}

/** A share link, or why there is none: the link is only ever extra. */
async function shareLink(trace, api) {
  if (!SANDBOX.test(trace.sandboxId ?? '')) return { link: null, note: 'No share link: this run was in a local sandbox.' };
  try {
    const made = await api('POST', '/v1/shares', { body: JSON.stringify({ trace_id: trace.id, sandbox_id: trace.sandboxId, allow_fork: false }),
      headers: { 'content-type': 'application/json' } });
    return { link: { url: new URL(made.url, DASHBOARD).href, expires: made.share?.expires ?? null }, note: null };
  } catch (error) {
    if (error?.data?.code === 'share_limit') return { link: null, note: 'No share link: your plan\'s share links are all in use.' };
    return { link: null, note: `No share link: ${oneLine(error?.message, 120)}.` };
  }
}

function gh(args, input) {
  const run = spawnSync('gh', args, { input, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  if (run.error?.code === 'ENOENT') throw Object.assign(new Error('GitHub CLI (gh) not found'), { code: 'ENOENT' });
  if (run.status !== 0) throw new Error(`gh ${args[0]} failed: ${oneLine(run.stderr || run.stdout, 300)}`);
  return run.stdout;
}

/** Posts the report on pull request `pr`, or updates the one this user posted there before. */
export function postComment(pr, body, run = gh) {
  const login = run(['api', 'user', '--jq', '.login']).trim();
  const pages = JSON.parse(run(['api', `repos/{owner}/{repo}/issues/${pr}/comments`, '--paginate', '--slurp']) || '[]');
  const mine = pages.flat().filter((c) => c?.user?.login === login && String(c.body ?? '').startsWith(MARKER)).at(-1);
  const payload = JSON.stringify({ body });
  if (mine) run(['api', '-X', 'PATCH', `repos/{owner}/{repo}/issues/comments/${mine.id}`, '--input', '-', '--silent'], payload);
  else run(['api', '-X', 'POST', `repos/{owner}/{repo}/issues/${pr}/comments`, '--input', '-', '--silent'], payload);
  return mine ? 'updated' : 'created';
}

export async function reportCommand(traceId, { pr = null, sandbox = null, link = false, dryRun = false } = {},
  { loadLocal = localTrace, api = call, post = postComment, say = console.log } = {}) {
  const id = String(traceId ?? '').trim();
  if (!id) throw new Error('Trace ID is required. Usage: raytrace report <trace-id> [--pr <number>] [--sandbox <rtp-id>] [--link] [--dry-run]');
  if (sandbox != null && !SANDBOX.test(sandbox)) throw new Error(`Not a cloud sandbox id: ${sandbox}. It looks like rtp- and 32 letters and digits.`);
  if (pr != null && !/^[1-9]\d{0,9}$/.test(String(pr))) throw new Error(`Not a pull request number: ${pr}`);
  const trace = (await loadLocal(id)) ?? (sandbox ? await cloudTrace(id, sandbox, api) : null);
  if (!trace) throw new Error(sandbox ? `Trace not found in sandbox ${sandbox}: ${id}` : `Trace not found on this machine: ${id}. For a cloud sandbox, add --sandbox <rtp-id>.`);
  // A link uses up one of the plan's share links, so only on request, and never on a dry run.
  const shared = link && !dryRun ? await shareLink(trace, api) : { link: null, note: null };
  const body = formatReport(trace, { link: shared.link, linkNote: shared.note });
  if (!pr || dryRun) { say(body); return { body, posted: null }; }
  try {
    const posted = post(pr, body);
    say(`Report ${posted} on pull request #${pr}.`);
    return { body, posted };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    say('The GitHub CLI (gh) is not installed, so nothing was posted. Here is the comment to paste:\n');
    say(body);
    return { body, posted: null };
  }
}
