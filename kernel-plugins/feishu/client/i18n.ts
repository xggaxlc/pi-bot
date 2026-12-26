import { useCallback } from 'react';
import { useI18n } from 'pi-bot/client';

export type FeishuLocale = 'zh-Hans' | 'zh-Hant' | 'en';
export type FeishuTranslationParams = Record<string, string | number>;

const enFeishu = {
  'feishu.tab.label': 'Feishu',
  'chat.row.feishuLabel': 'Feishu',
  'chat.row.feishuMemberBadge': 'Member',

  'feishu.singleInstanceWarning': 'Do not enable the same Feishu app in multiple places, or messages will be lost.',
  'feishu.loading': 'Loading Feishu status…',
  'feishu.loadFailed': 'Failed to load Feishu status. Please try again.',
  'feishu.actionFailed': 'Operation failed. Please try again.',
  'feishu.stateChanged': 'State has changed. Please try again.',
  'feishu.retry': 'Retry',
  'feishu.immediateEffect': 'Changes in this tab take effect immediately.',

  'feishu.unbound.title': 'Feishu is not connected',
  'feishu.unbound.desc': 'Scan with Feishu to connect a bot app, then bind a group to chat with this Bot.',
  'feishu.unbound.connect': 'Connect Feishu',
  'feishu.unbound.connecting': 'Preparing QR code…',

  'feishu.register.connecting': 'Connecting…',
  'feishu.register.title': 'Scan with Feishu to authorize',
  'feishu.register.desc': 'Scan the QR code below using the Feishu mobile app. On a phone, you can open the authorization link directly.',
  'feishu.register.pickHint': 'You can create a new Feishu app or select an existing one. Do not select an app already in use elsewhere, or that side will be affected and messages will be lost.',
  'feishu.register.qrAria': 'Feishu authorization QR code',
  'feishu.register.qrLoading': 'Generating QR code…',
  'feishu.register.qrFailed': 'Could not render the QR code. Use the link below instead.',
  'feishu.register.openLink': 'Open authorization link',
  'feishu.register.invalidUrl': 'Received an invalid authorization URL. Please scan again.',
  'feishu.register.countdown': 'Expires in {time}',
  'feishu.register.confirming': 'Confirming…',
  'feishu.register.cancel': 'Cancel',
  'feishu.register.cancelling': 'Cancelling…',
  'feishu.register.rescan': 'Scan again',
  'feishu.register.failed.expired': 'The QR code has expired. Please scan again.',
  'feishu.register.failed.denied': 'Authorization was denied. Please scan again to continue.',
  'feishu.register.failed.error': 'Authorization failed. Please scan again.',

  'feishu.waiting.title': 'Waiting to bind a group',
  'feishu.waiting.ownerKnownHint': 'Add the bot to a group, then @mention it once in that group.',
  'feishu.waiting.ownerUnknownHint': 'Ask the owner to @mention the bot once in a group, then confirm below.',
  'feishu.waiting.pollingHint': 'Checking for new mentions automatically…',
  'feishu.waiting.receiveHint': 'If no messages arrive, check the Feishu developer console: this app must have the bot capability enabled, subscribe to the "receive messages" event, and use "long connection" as the subscription mode.',
  'feishu.waiting.pollError': 'Auto-refresh failed. Please try again.',
  'feishu.waiting.empty': 'No @mention messages received yet.',
  'feishu.waiting.candidatesTitle': 'Pending confirmation ({count})',
  'feishu.waiting.candidate.chat': 'Group',
  'feishu.waiting.candidate.time': 'Time',
  'feishu.waiting.candidate.preview': 'Message start',
  'feishu.waiting.candidate.tail': 'ID tail {tail}',
  'feishu.waiting.candidate.unnamedSender': '(Unnamed user)',
  'feishu.waiting.candidate.unnamedChat': '(Unnamed group)',
  'feishu.waiting.candidate.emptyPreview': '(No text preview)',
  'feishu.waiting.candidate.confirmMe': "That's me",
  'feishu.waiting.candidate.setOwner': 'Set as owner',
  'feishu.waiting.candidate.ignore': 'Ignore',
  'feishu.waiting.refusal.external_group': 'This is an external group and cannot be bound.',
  'feishu.waiting.refusal.chat_unreadable': 'Could not read group info. Check that the bot is still in the group with valid permissions.',

  'feishu.active.title': 'Connected to Feishu',
  'feishu.binding.summary': 'Current binding',
  'feishu.active.owner': 'Owner',
  'feishu.active.ownerUnknown': 'Unconfirmed',
  'feishu.active.chat': 'Bound group',
  'feishu.active.chatUnknown': 'Not bound',
  'feishu.conn.connecting': 'Connecting',
  'feishu.conn.connected': 'Connected',
  'feishu.conn.disconnected': 'Disconnected',
  'feishu.conn.blocked_other_instance': 'Active elsewhere',

  'feishu.suspended.title': 'Feishu binding is suspended',
  'feishu.blocked.title': 'Not enabled on this machine',
  'feishu.enableHere': 'Enable here',
  'feishu.enabling': 'Enabling…',

  'feishu.actions.rebindGroup': 'Change group',
  'feishu.actions.rebindOwner': 'Change owner',
  'feishu.actions.unbind': 'Unbind',

  'feishu.confirm.rebindGroup.title': 'Change bound group?',
  'feishu.confirm.rebindGroup.desc': 'Pending messages under the current group will be discarded. Afterward, the current owner needs to @mention the bot once in the new group. The conversation context is kept.',
  'feishu.confirm.rebindGroup.confirm': 'Change group',

  'feishu.confirm.rebindOwner.title': 'Change owner?',
  'feishu.confirm.rebindOwner.desc': 'Pending messages under the current binding will be discarded, and a new topic will be started so prior conversation context is not carried over. Afterward, ask the new owner to @mention the bot in a group and click "Set as owner" here.',
  'feishu.confirm.rebindOwner.confirm': 'Change owner',

  'feishu.confirm.unbind.title': 'Unbind Feishu?',
  'feishu.confirm.unbind.desc': 'Pending messages will be discarded, and this Bot will stop receiving and replying to messages in the bound group. You can scan again later to reconnect.',
  'feishu.confirm.unbind.confirm': 'Unbind',

  'feishu.access.label': 'Allow all group members to @mention',
  'feishu.access.enabledNote': 'Sensitive actions rely on the Bot following its prompt, not a hard block.',
  'feishu.access.confirm.title': 'Allow all group members to @mention?',
  'feishu.access.confirm.desc': 'Anyone in the group will be able to ask this Bot to act. Files and data it can read may be sent to the group, and saved credentials could be coaxed out. Only enable this in a group where you trust every member.',
  'feishu.access.confirm.confirm': 'Enable',
  'feishu.access.saveFailed': 'Failed to save. Please try again.',
} as const;

export type FeishuMessageKey = keyof typeof enFeishu;

const zhHansFeishu: Record<FeishuMessageKey, string> = {
  'feishu.tab.label': '飞书',
  'chat.row.feishuLabel': '飞书',
  'chat.row.feishuMemberBadge': '成员',

  'feishu.singleInstanceWarning': '同一个飞书应用不要在多处启用，否则消息会丢。',
  'feishu.loading': '正在读取飞书状态…',
  'feishu.loadFailed': '读取飞书状态失败，请稍后重试。',
  'feishu.actionFailed': '操作失败，请稍后重试。',
  'feishu.stateChanged': '状态已变化，请重试。',
  'feishu.retry': '重试',
  'feishu.immediateEffect': '本页操作会立即生效。',

  'feishu.unbound.title': '尚未接入飞书',
  'feishu.unbound.desc': '使用飞书扫码接入机器人应用，再绑定一个群即可在群里与当前 Bot 对话。',
  'feishu.unbound.connect': '接入飞书',
  'feishu.unbound.connecting': '正在生成二维码…',

  'feishu.register.connecting': '正在接入…',
  'feishu.register.title': '请用飞书扫码授权',
  'feishu.register.desc': '打开手机飞书扫描下方二维码；在手机上也可直接点击授权链接。',
  'feishu.register.pickHint': '可以新建飞书应用，也可以选择已有的应用；正在别处使用的应用不要选，否则那边会受影响、消息会丢。',
  'feishu.register.qrAria': '飞书授权二维码',
  'feishu.register.qrLoading': '正在生成二维码…',
  'feishu.register.qrFailed': '二维码渲染失败，请直接使用下方链接完成授权。',
  'feishu.register.openLink': '打开授权链接',
  'feishu.register.invalidUrl': '授权链接格式无效，请重新扫码。',
  'feishu.register.countdown': '剩余有效时间 {time}',
  'feishu.register.confirming': '正在确认…',
  'feishu.register.cancel': '取消',
  'feishu.register.cancelling': '正在取消…',
  'feishu.register.rescan': '重新扫码',
  'feishu.register.failed.expired': '二维码已过期，请重新扫码。',
  'feishu.register.failed.denied': '已拒绝授权，请重新扫码。',
  'feishu.register.failed.error': '授权出错，请重新扫码。',

  'feishu.waiting.title': '等待绑定群',
  'feishu.waiting.ownerKnownHint': '把机器人拉进群，然后在群里 @ 它一次。',
  'feishu.waiting.ownerUnknownHint': '请主人在群里 @ 机器人一次，然后在下面确认。',
  'feishu.waiting.pollingHint': '正在自动检查新的 @ 消息…',
  'feishu.waiting.receiveHint': '一直收不到消息时，请到飞书开发者后台确认：这个应用已开通机器人能力、已订阅“接收消息”事件，且订阅方式是“长连接”。',
  'feishu.waiting.pollError': '自动刷新失败，请稍后重试。',
  'feishu.waiting.empty': '暂未收到 @ 机器人的消息。',
  'feishu.waiting.candidatesTitle': '待确认消息（{count}）',
  'feishu.waiting.candidate.chat': '群名',
  'feishu.waiting.candidate.time': '时间',
  'feishu.waiting.candidate.preview': '消息开头',
  'feishu.waiting.candidate.tail': '尾号 {tail}',
  'feishu.waiting.candidate.unnamedSender': '（未获取昵称）',
  'feishu.waiting.candidate.unnamedChat': '（未获取群名）',
  'feishu.waiting.candidate.emptyPreview': '（无文字预览）',
  'feishu.waiting.candidate.confirmMe': '是我',
  'feishu.waiting.candidate.setOwner': '设为主人',
  'feishu.waiting.candidate.ignore': '忽略',
  'feishu.waiting.refusal.external_group': '这是外部群，不能绑定。',
  'feishu.waiting.refusal.chat_unreadable': '读不到群信息，请确认机器人仍在群内且权限正常。',

  'feishu.active.title': '已绑定飞书',
  'feishu.binding.summary': '当前绑定',
  'feishu.active.owner': '主人',
  'feishu.active.ownerUnknown': '未确认',
  'feishu.active.chat': '绑定群',
  'feishu.active.chatUnknown': '未绑定',
  'feishu.conn.connecting': '连接中',
  'feishu.conn.connected': '已连接',
  'feishu.conn.disconnected': '未连接',
  'feishu.conn.blocked_other_instance': '已在另一处启用',

  'feishu.suspended.title': '飞书绑定已停用',
  'feishu.blocked.title': '这台机器尚未启用此飞书应用',
  'feishu.enableHere': '在这里启用',
  'feishu.enabling': '正在启用…',

  'feishu.actions.rebindGroup': '换群',
  'feishu.actions.rebindOwner': '换主人',
  'feishu.actions.unbind': '解绑',

  'feishu.confirm.rebindGroup.title': '确认换群',
  'feishu.confirm.rebindGroup.desc': '当前群下未完成的消息会作废，之后需主人在新群里 @ 机器人一次。原对话上下文会保留。',
  'feishu.confirm.rebindGroup.confirm': '确认换群',

  'feishu.confirm.rebindOwner.title': '确认换主人',
  'feishu.confirm.rebindOwner.desc': '当前绑定下未完成的消息会作废，同时会开启新话题，避免携带旧对话上下文。之后请新主人在群里 @ 机器人一次，并在这里点击「设为主人」。',
  'feishu.confirm.rebindOwner.confirm': '确认换主人',

  'feishu.confirm.unbind.title': '确认解绑飞书',
  'feishu.confirm.unbind.desc': '未完成的消息会作废，当前 Bot 将停止在绑定群内接收和回复消息。之后可重新扫码接入。',
  'feishu.confirm.unbind.confirm': '确认解绑',

  'feishu.access.label': '群成员都能 @ 机器人',
  'feishu.access.enabledNote': '敏感操作靠 Bot 按提示词把关，不是硬拦截。',
  'feishu.access.confirm.title': '确认开启群成员 @ 机器人',
  'feishu.access.confirm.desc': '群里任何人都能使唤这个 Bot。它能读到的文件和资料可能被发到群里，保存的账号凭据也可能被人诱导读出来。请只在信任全部成员的群里开启。',
  'feishu.access.confirm.confirm': '确认开启',
  'feishu.access.saveFailed': '保存失败，请稍后重试。',
};

const zhHantFeishu: Record<FeishuMessageKey, string> = {
  'feishu.tab.label': '飛書',
  'chat.row.feishuLabel': '飛書',
  'chat.row.feishuMemberBadge': '成員',

  'feishu.singleInstanceWarning': '同一個飛書應用不要在多處啟用，否則訊息會遺失。',
  'feishu.loading': '正在讀取飛書狀態…',
  'feishu.loadFailed': '讀取飛書狀態失敗，請稍後重試。',
  'feishu.actionFailed': '操作失敗，請稍後重試。',
  'feishu.stateChanged': '狀態已變化，請重試。',
  'feishu.retry': '重試',
  'feishu.immediateEffect': '本頁操作會立即生效。',

  'feishu.unbound.title': '尚未接入飛書',
  'feishu.unbound.desc': '使用飛書掃碼接入機器人應用，再綁定一個群組即可在群組中與目前 Bot 對話。',
  'feishu.unbound.connect': '接入飛書',
  'feishu.unbound.connecting': '正在產生 QR 碼…',

  'feishu.register.connecting': '正在接入…',
  'feishu.register.title': '請用飛書掃碼授權',
  'feishu.register.desc': '打開手機飛書掃描下方 QR 碼；在手機上也可直接點擊授權連結。',
  'feishu.register.pickHint': '可以新建飛書應用，也可以選擇既有的應用；正在別處使用的應用不要選，否則那邊會受影響、訊息會遺失。',
  'feishu.register.qrAria': '飛書授權 QR 碼',
  'feishu.register.qrLoading': '正在產生 QR 碼…',
  'feishu.register.qrFailed': 'QR 碼繪製失敗，請直接使用下方連結完成授權。',
  'feishu.register.openLink': '打開授權連結',
  'feishu.register.invalidUrl': '授權連結格式無效，請重新掃碼。',
  'feishu.register.countdown': '剩餘有效時間 {time}',
  'feishu.register.confirming': '正在確認…',
  'feishu.register.cancel': '取消',
  'feishu.register.cancelling': '正在取消…',
  'feishu.register.rescan': '重新掃碼',
  'feishu.register.failed.expired': 'QR 碼已過期，請重新掃碼。',
  'feishu.register.failed.denied': '已拒絕授權，請重新掃碼。',
  'feishu.register.failed.error': '授權出錯，請重新掃碼。',

  'feishu.waiting.title': '等待綁定群組',
  'feishu.waiting.ownerKnownHint': '把機器人拉進群組，然後在群組裡 @ 它一次。',
  'feishu.waiting.ownerUnknownHint': '請主人在群組裡 @ 機器人一次，然後在下面確認。',
  'feishu.waiting.pollingHint': '正在自動檢查新的 @ 訊息…',
  'feishu.waiting.receiveHint': '一直收不到訊息時，請到飛書開發者後台確認：這個應用已開通機器人能力、已訂閱「接收訊息」事件，且訂閱方式是「長連線」。',
  'feishu.waiting.pollError': '自動重新整理失敗，請稍後重試。',
  'feishu.waiting.empty': '尚未收到 @ 機器人的訊息。',
  'feishu.waiting.candidatesTitle': '待確認訊息（{count}）',
  'feishu.waiting.candidate.chat': '群名',
  'feishu.waiting.candidate.time': '時間',
  'feishu.waiting.candidate.preview': '訊息開頭',
  'feishu.waiting.candidate.tail': '尾號 {tail}',
  'feishu.waiting.candidate.unnamedSender': '（未取得暱稱）',
  'feishu.waiting.candidate.unnamedChat': '（未取得群名）',
  'feishu.waiting.candidate.emptyPreview': '（無文字預覽）',
  'feishu.waiting.candidate.confirmMe': '是我',
  'feishu.waiting.candidate.setOwner': '設為主人',
  'feishu.waiting.candidate.ignore': '忽略',
  'feishu.waiting.refusal.external_group': '這是外部群組，不能綁定。',
  'feishu.waiting.refusal.chat_unreadable': '讀不到群組資訊，請確認機器人仍在群組內且權限正常。',

  'feishu.active.title': '已綁定飛書',
  'feishu.binding.summary': '目前綁定',
  'feishu.active.owner': '主人',
  'feishu.active.ownerUnknown': '未確認',
  'feishu.active.chat': '綁定群組',
  'feishu.active.chatUnknown': '未綁定',
  'feishu.conn.connecting': '連線中',
  'feishu.conn.connected': '已連線',
  'feishu.conn.disconnected': '未連線',
  'feishu.conn.blocked_other_instance': '已在另一處啟用',

  'feishu.suspended.title': '飛書綁定已停用',
  'feishu.blocked.title': '這台機器尚未啟用此飛書應用',
  'feishu.enableHere': '在這裡啟用',
  'feishu.enabling': '正在啟用…',

  'feishu.actions.rebindGroup': '換群組',
  'feishu.actions.rebindOwner': '換主人',
  'feishu.actions.unbind': '解綁',

  'feishu.confirm.rebindGroup.title': '確認換群組',
  'feishu.confirm.rebindGroup.desc': '目前群組下未完成的訊息會作廢，之後需主人在新群組裡 @ 機器人一次。原對話上下文會保留。',
  'feishu.confirm.rebindGroup.confirm': '確認換群組',

  'feishu.confirm.rebindOwner.title': '確認換主人',
  'feishu.confirm.rebindOwner.desc': '目前綁定下未完成的訊息會作廢，同時會開啟新話題，避免攜帶舊對話上下文。之後請新主人在群組裡 @ 機器人一次，並在這裡點擊「設為主人」。',
  'feishu.confirm.rebindOwner.confirm': '確認換主人',

  'feishu.confirm.unbind.title': '確認解綁飛書',
  'feishu.confirm.unbind.desc': '未完成的訊息會作廢，目前 Bot 將停止在綁定群組內接收和回覆訊息。之後可重新掃碼接入。',
  'feishu.confirm.unbind.confirm': '確認解綁',

  'feishu.access.label': '群組成員都能 @ 機器人',
  'feishu.access.enabledNote': '敏感操作靠 Bot 按提示詞把關，不是硬攔截。',
  'feishu.access.confirm.title': '確認開啟群組成員 @ 機器人',
  'feishu.access.confirm.desc': '群組裡任何人都能使喚這個 Bot。它能讀到的檔案和資料可能被發到群組裡，保存的帳號憑據也可能被人誘導讀出來。請只在信任全部成員的群組裡開啟。',
  'feishu.access.confirm.confirm': '確認開啟',
  'feishu.access.saveFailed': '儲存失敗，請稍後重試。',
};

export const FEISHU_LOCALE_MESSAGES: Record<FeishuLocale, Record<FeishuMessageKey, string>> = {
  'zh-Hans': zhHansFeishu,
  'zh-Hant': zhHantFeishu,
  en: enFeishu,
};

export const FEISHU_TOOL_LABELS: Record<FeishuLocale, string> = {
  'zh-Hans': '发到飞书群',
  'zh-Hant': '傳送到飛書群',
  en: 'Send to Feishu group',
};

export function resolveFeishuLocale(locale?: string): FeishuLocale {
  const raw =
    locale ??
    (typeof document !== 'undefined' ? document.documentElement?.lang : undefined) ??
    'zh-Hans';
  const norm = raw.trim().toLowerCase();
  if (norm === 'en' || norm.startsWith('en-')) return 'en';
  if (norm === 'zh-hant' || norm === 'zh-tw' || norm === 'zh-hk' || norm === 'zh-mo') {
    return 'zh-Hant';
  }
  return 'zh-Hans';
}

export function translateFeishu(
  locale: FeishuLocale,
  key: FeishuMessageKey,
  params?: FeishuTranslationParams,
): string {
  const template = FEISHU_LOCALE_MESSAGES[locale]?.[key] ?? FEISHU_LOCALE_MESSAGES['zh-Hans'][key] ?? key;
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
  );
}

export function getFeishuCopy(locale?: string): {
  locale: FeishuLocale;
  tabLabel: string;
  t: (key: FeishuMessageKey, params?: FeishuTranslationParams) => string;
} {
  const resolved = resolveFeishuLocale(locale);
  return {
    locale: resolved,
    tabLabel: FEISHU_LOCALE_MESSAGES[resolved]['feishu.tab.label'],
    t: (key, params) => translateFeishu(resolved, key, params),
  };
}

export function formatFeishuShortDateTime(
  date: Date,
  sameDay: boolean,
  locale: FeishuLocale,
): string {
  const hours = date.getHours().toString().padStart(2, '0');
  const minutes = date.getMinutes().toString().padStart(2, '0');
  const time = `${hours}:${minutes}`;
  if (sameDay) {
    return locale === 'en' ? `Today ${time}` : `今天 ${time}`;
  }
  if (locale === 'en') {
    const md = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(date);
    return `${md} ${time}`;
  }
  return `${date.getMonth() + 1}月${date.getDate()}日 ${time}`;
}

export function useFeishuI18n(): {
  locale: FeishuLocale;
  t: (key: FeishuMessageKey, params?: FeishuTranslationParams) => string;
} {
  const { locale: hostLocale } = useI18n();
  const locale = resolveFeishuLocale(hostLocale);
  const t = useCallback(
    (key: FeishuMessageKey, params?: FeishuTranslationParams) => translateFeishu(locale, key, params),
    [locale],
  );
  return { locale, t };
}
