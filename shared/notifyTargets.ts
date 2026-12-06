// Creating Cribl notification targets from the app (POST /notification-targets). Pure: the form's
// values become the request body, and the problems are listed before anything is sent.
//
// Fields follow Cribl's RestNotificationTargetSchema (src/share/NotificationTargetTypes.ts and the
// webhook, smtp and aws/sns base schemas it builds on). The webhook auth fields (authType, username,
// password, token) and the SNS credential fields (awsAuthenticationMethod, awsApiKey, awsSecretKey)
// use Cribl's common auth names; those two shared schemas were not read directly. Unverified on a
// live org. Secrets go to Cribl only; the app never stores them.

export type TargetType = 'slack' | 'webhook' | 'pager_duty' | 'sns' | 'smtp';

export const TARGET_ID = /^[a-zA-Z0-9_-]+$/;

export interface TargetForm {
  id: string;
  type: TargetType;
  /** slack, webhook */
  url?: string;
  /** webhook */
  method?: 'POST' | 'PUT' | 'PATCH';
  format?: 'ndjson' | 'json_array';
  authType?: 'none' | 'basic' | 'token';
  username?: string;
  password?: string;
  token?: string;
  /** pager_duty */
  routingKey?: string;
  severity?: 'info' | 'warning' | 'error' | 'critical';
  /** sns */
  region?: string;
  destinationType?: 'topic' | 'phoneNumber';
  topicArn?: string;
  topicType?: 'standard' | 'fifo';
  messageGroupId?: string;
  phoneNumber?: string;
  awsAuthenticationMethod?: 'auto' | 'manual';
  awsApiKey?: string;
  awsSecretKey?: string;
  /** smtp */
  host?: string;
  port?: number;
  from?: string;
  encryptionOption?: 'STARTTLS' | 'STARTTLS_REQUIRED' | 'TLS' | 'NONE';
  smtpUsername?: string;
  smtpPassword?: string;
}

export const TARGET_TYPE_INFO: Record<TargetType, { label: string; what: string }> = {
  slack: { label: 'Slack', what: 'Posts to a Slack channel through an Incoming Webhook URL.' },
  webhook: { label: 'Webhook', what: 'Sends an HTTP request to any URL.' },
  pager_duty: { label: 'PagerDuty', what: 'Opens a PagerDuty event through an integration routing key.' },
  sns: { label: 'Amazon SNS', what: 'Publishes to an SNS topic or texts a phone number.' },
  smtp: { label: 'Email', what: 'Sends email through your SMTP server. Recipients are chosen per run.' },
};

export const SNS_PHONE = /^\+[1-9]\d{6,14}$/;

const t = (v?: string) => (v ?? '').trim();

export function validateTargetForm(f: TargetForm, existingIds: string[] = []): string[] {
  const out: string[] = [];
  const id = t(f.id);
  if (!id) out.push('Enter an ID for the target.');
  else if (!TARGET_ID.test(id)) out.push('The ID can contain letters, numbers, "_" and "-" only.');
  else if (existingIds.some((x) => x.toLowerCase() === id.toLowerCase())) out.push(`A notification target named ${id} already exists.`);
  switch (f.type) {
    case 'slack':
      if (!/^https:\/\/[a-zA-Z0-9-.]+\/\S+$/.test(t(f.url))) out.push('Enter the Slack Incoming Webhook URL (https://hooks.slack.com/services/…).');
      break;
    case 'webhook':
      if (!/^https?:\/\/\S+$/.test(t(f.url))) out.push('Enter the URL, starting with https:// or http://.');
      if (f.authType === 'basic' && (!t(f.username) || !f.password)) out.push('Basic authentication needs a username and password.');
      if (f.authType === 'token' && !t(f.token)) out.push('Token authentication needs a token.');
      break;
    case 'pager_duty':
      if (!/^[A-Za-z0-9]{32}$/.test(t(f.routingKey))) out.push('The PagerDuty routing key is 32 letters and numbers.');
      break;
    case 'sns':
      if (!/^[a-z]{2}(-[a-z]+)+-\d$/.test(t(f.region))) out.push('Enter the AWS region, for example us-east-1.');
      if ((f.destinationType ?? 'topic') === 'topic') {
        if (!/^arn:aws[a-z-]*:sns:/.test(t(f.topicArn))) out.push('Enter the topic ARN (arn:aws:sns:…).');
        if (f.topicType === 'fifo' && !t(f.messageGroupId)) out.push('A FIFO topic needs a message group ID.');
      } else if (!SNS_PHONE.test(t(f.phoneNumber))) out.push('Enter the phone number in international format, for example +14155550100.');
      if (f.awsAuthenticationMethod === 'manual' && (!t(f.awsApiKey) || !f.awsSecretKey)) out.push('Manual AWS credentials need an access key and a secret key.');
      break;
    case 'smtp':
      if (!t(f.host)) out.push('Enter the SMTP server host name.');
      if (!(Number.isInteger(f.port) && f.port! >= 1 && f.port! <= 65535)) out.push('Enter the SMTP port, usually 587 or 25.');
      if (!/^[^@\s]+@[^@\s]+$/.test(t(f.from))) out.push('Enter the sender email address.');
      if (t(f.smtpUsername) && !f.smtpPassword) out.push('Enter the SMTP password for that username.');
      break;
  }
  return out;
}

/** Strings JS-expression fields need quoting: Cribl evaluates topicArn and messageGroupId as expressions. */
const jsString = (v: string) => (v.startsWith('arn:') ? v : `'${v.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`);

/** The POST /notification-targets body. Only the fields that apply to the type are sent. */
export function targetBody(f: TargetForm): Record<string, unknown> {
  const base = { id: t(f.id), type: f.type };
  switch (f.type) {
    case 'slack':
      return { ...base, url: t(f.url) };
    case 'webhook': {
      const auth = f.authType ?? 'none';
      return {
        ...base,
        url: t(f.url),
        method: f.method ?? 'POST',
        format: f.format ?? 'json_array',
        authType: auth,
        ...(auth === 'basic' ? { username: t(f.username), password: f.password } : {}),
        ...(auth === 'token' ? { token: t(f.token) } : {}),
      };
    }
    case 'pager_duty':
      return { ...base, routingKey: t(f.routingKey), severity: f.severity ?? 'error' };
    case 'sns': {
      const dest = f.destinationType ?? 'topic';
      const topicType = f.topicType ?? 'standard';
      const auth = f.awsAuthenticationMethod ?? 'auto';
      return {
        ...base,
        region: t(f.region),
        destinationType: dest,
        ...(dest === 'topic'
          ? { topicArn: jsString(t(f.topicArn)), topicType, ...(topicType === 'fifo' ? { messageGroupId: jsString(t(f.messageGroupId)) } : {}) }
          : { phoneNumber: t(f.phoneNumber) }),
        awsAuthenticationMethod: auth,
        ...(auth === 'manual' ? { awsApiKey: t(f.awsApiKey), awsSecretKey: f.awsSecretKey } : {}),
      };
    }
    case 'smtp':
      return {
        ...base,
        host: t(f.host),
        port: f.port ?? 587,
        from: t(f.from),
        encryptionOption: f.encryptionOption ?? 'STARTTLS',
        ...(t(f.smtpUsername) ? { username: t(f.smtpUsername), password: f.smtpPassword } : {}),
      };
  }
}

/** Plain lines for the confirmation: what gets created and where it sends. Never shows secrets. */
export function describeTargetForm(f: TargetForm): string[] {
  const info = TARGET_TYPE_INFO[f.type];
  const where = (() => {
    switch (f.type) {
      case 'slack': return `Posts to the Slack webhook ${redactUrl(t(f.url))}.`;
      case 'webhook': return `Sends ${f.method ?? 'POST'} requests to ${redactUrl(t(f.url))}${f.authType && f.authType !== 'none' ? ` with ${f.authType} authentication` : ''}.`;
      case 'pager_duty': return `Opens PagerDuty events (severity ${f.severity ?? 'error'}) with the routing key ending ${t(f.routingKey).slice(-4)}.`;
      case 'sns': return (f.destinationType ?? 'topic') === 'topic' ? `Publishes to ${t(f.topicArn)} in ${t(f.region)}.` : `Texts ${t(f.phoneNumber)} through SNS in ${t(f.region)}.`;
      case 'smtp': return `Sends email from ${t(f.from)} through ${t(f.host)}:${f.port ?? 587} (${f.encryptionOption ?? 'STARTTLS'}).`;
    }
  })();
  return [
    `Creates the ${info.label} notification target ${t(f.id)} in Cribl.`,
    where,
    'Every Cribl user who can see notification targets can use it, including Cribl Search alerts. The app never edits or deletes it.',
  ];
}

/** Shows the host and hides the path, which for Slack and many webhooks is the secret. */
export function redactUrl(u: string): string {
  const m = u.match(/^(https?:\/\/[^/]+)(\/.*)?$/);
  return m ? `${m[1]}${m[2] ? '/…' : ''}` : u;
}
