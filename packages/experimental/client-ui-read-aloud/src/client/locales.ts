/** Locale-owned copy for experimental read-aloud. */
import type {} from '@deepseek-ai/dsh-client-ui-slots'

/** Dictionary namespace for every read-aloud control. */
export const NS = 'read-aloud'

/** Chinese dictionary and key source. */
export const zh = {
  'notice.sign-in-required': '请管理员配置朗读凭据',
  'notice.api-key-invalid': '朗读凭据无效，请联系管理员',
  'settings.signInRequired': '请管理员配置朗读凭据，配置后回复下方会显示朗读按钮。',
  'settings.unavailable': '朗读未开启或不可用。请联系管理员检查云朗读开关和服务配置。',
  'settings.billing': '确认后分段提交回复正文。朗读和试听都可能产生费用。停止后不再提交后续段落。',
  'settings.summary': '朗读回复、选择音色和试听',
  'sample.credential': '无法试听，请管理员检查朗读凭据和额度。',
  'confirm.reply': '允许将这条回复的可朗读正文分段发送到 {destination} 吗？可能产生费用。停止朗读即可撤销授权。此授权不包括听写。',
  'confirm.sample': '允许向 {destination} 发送固定示例句进行试听吗？可能产生费用。不会发送对话内容。',
  'read': '朗读',
  'stop': '停止朗读',
  'downloadAudio': '下载音频 (.wav)',
  'saveAudioToDocuments': '保存音频到我的文档',
  'notice.no-text': '这条回复没有可朗读的文字',
  'notice.failed': '朗读中断，再次点击朗读按钮可继续',
  'notice.rate-limited': '语音合成请求过于频繁，稍后再次点击朗读按钮可继续',
  'notice.service-unavailable': '语音合成服务暂时不可用，稍后再次点击朗读按钮可继续',
  'notice.timeout': '语音合成超时，再次点击朗读按钮可继续',
  'notice.service-error': '语音合成出错，再次点击朗读按钮可继续',
  'notice.quota-exceeded': 'DeepSeek 账户余额不足，无法继续朗读',
  'notice.text-rejected': '这段内容无法朗读',
  'settings.languages': '朗读支持普通话、粤语、英语、日语、韩语、马来语、阿拉伯语、印尼语、泰语和越南语，按回复的文字自动识别语种。',
  'settings.guide': '语音合成指南',
  'settings.guideUrl': 'https://api-docs.deepseek.com/zh-cn/guides/tts',
  'settings.voice': '音色',
  'settings.sample': '试听',
  'settings.sampleStop': '停止试听',
  'settings.sampleLanguage': 'zh',
  'settings.voiceFailed': '音色没有保存，请稍后再试',
  'voice.stella': '海星（女声）',
  'voice.tide': '暗潮（男声）',
  'sample.unavailable': '试听失败，语音合成服务暂时不可用',
}

/** Every dictionary key. */
export type ReadAloudKey = keyof typeof zh

/** English dictionary with the same complete key set. */
export const en: Record<ReadAloudKey, string> = {
  'notice.sign-in-required': 'Ask an administrator to configure the read-aloud credential',
  'notice.api-key-invalid': 'The read-aloud credential is invalid. Contact an administrator.',
  'settings.signInRequired': 'Ask an administrator to configure the credential to show Read aloud under replies.',
  'settings.unavailable': 'Read aloud is off or unavailable. Ask an administrator to check the cloud read-aloud settings.',
  'settings.billing': 'After confirmation the reply is sent in segments. Reading and samples may incur charges. Stopping prevents further submissions.',
  'settings.summary': 'Read replies, choose a voice and hear a sample',
  'sample.credential': 'Cannot play the sample. Ask an administrator to check the credential and balance.',
  'confirm.reply': 'Send the readable text of this reply to {destination} in segments? Charges may apply. Stop reading to revoke approval. This does not enable dictation.',
  'confirm.sample': 'Send a fixed sample sentence to {destination}? Charges may apply. No conversation text is sent.',
  'read': 'Read aloud',
  'stop': 'Stop reading',
  'downloadAudio': 'Download audio (.wav)',
  'saveAudioToDocuments': 'Save audio to My Documents',
  'notice.no-text': 'This reply has no text to read aloud',
  'notice.failed': 'Reading was interrupted. Select Read aloud again to continue',
  'notice.rate-limited': 'Too many speech synthesis requests. Select Read aloud again in a moment to continue',
  'notice.service-unavailable': 'Speech synthesis is unavailable right now. Select Read aloud again in a moment to continue',
  'notice.timeout': 'Speech synthesis timed out. Select Read aloud again to continue',
  'notice.service-error': 'Speech synthesis failed. Select Read aloud again to continue',
  'notice.quota-exceeded': 'Your DeepSeek balance is too low to continue reading',
  'notice.text-rejected': 'This content cannot be read aloud',
  'settings.languages': 'Reading supports Mandarin, Cantonese, English, Japanese, Korean, Malay, Arabic, Indonesian, Thai, and Vietnamese. The language is detected from the text of the reply.',
  'settings.guide': 'Speech synthesis guide',
  'settings.guideUrl': 'https://api-docs.deepseek.com/guides/tts',
  'settings.voice': 'Voice',
  'settings.sample': 'Listen',
  'settings.sampleStop': 'Stop',
  'settings.sampleLanguage': 'en',
  'settings.voiceFailed': 'The voice was not saved. Try again in a moment',
  'voice.stella': 'Stella (female)',
  'voice.tide': 'Tide (male)',
  'sample.unavailable': 'The sample could not be played. Speech synthesis is unavailable right now',
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Experimental read-aloud control, notices, and bundle details. */
    'read-aloud': ReadAloudKey
  }
}
