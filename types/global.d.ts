interface PresetAddressItem {
  lon: string;
  lat: string;
  address: string;
}

interface AntiFirstPlaceCourseOverrideConfig {
  enabled?: boolean;
  minSeconds?: number;
  maxSeconds?: number;
}

interface AntiFirstPlaceMonitorConfig {
  enabled: boolean;
  minSeconds: number;
  maxSeconds: number;
  courseOverrides?: Record<string, AntiFirstPlaceCourseOverrideConfig>;
}

interface MonitorConfig {
  delay: number;
  lon?: number | string;
  lat?: number | string;
  address?: string;
  presetAddress?: PresetAddressItem[];
  antiFirstPlace?: AntiFirstPlaceMonitorConfig;
}

interface MailConfig {
  enabled: boolean;
  host: string;
  ssl: boolean;
  port: number;
  user: string;
  pass: string;
  to: string;
}

interface BarkConfig {
  enabled: boolean;
  serverUrl?: string;
  deviceKey?: string;
  pushUrl?: string;
  group?: string;
  sound?: string;
}

interface WebhookConfig {
  enabled: boolean;
  url: string;
  secret?: string;
  provider?: 'dingtalk' | 'feishu' | 'wecom' | 'serverchan' | 'pushplus' | 'custom';
  headers?: Record<string, string>;
}

interface NotificationConfig {
  bark?: BarkConfig;
  webhooks?: WebhookConfig[];
}

interface ScheduleWindow {
  days: number[];
  start: string;
  end: string;
  courseId?: string;
  courseName?: string;
  weeks?: string | number[];
}

interface ScheduleConfig {
  enabled: boolean;
  strictScheduleMode?: boolean;
  termStartDate?: string;
  courseWhitelist?: string[];
  activeIntervalSec?: number;
  idleIntervalSec?: number;
  windows?: ScheduleWindow[];
}

interface MultiAccountConfig {
  enabled?: boolean;
  maxConcurrency?: number;
  staggerMinSec?: number;
  staggerMaxSec?: number;
}

type AiProviderId =
  | 'zhipu'
  | 'dashscope'
  | 'siliconflow'
  | 'deepseek'
  | 'ollama'
  | 'custom'
  | 'gemini';

interface AiConfig {
  provider?: AiProviderId;
  apiKey?: string;
  baseUrl?: string;
  chatModel?: string;
  visionModel?: string;
  geminiApiKey?: string;
  geminiModel?: string;
}

interface HomeworkRadarConfig {
  enabled?: boolean;
  intervalHours?: number;
}

interface ImWatcherConfig {
  enabled?: boolean;
}

interface cqServerConfig {
  cq_enabled: boolean;
  target_type: string;
  target_id: number;
  ws_url: string;
}

interface BasicCookie {
  _uid: string;
  UID?: string;
  _d: string;
  uf: string;
  vc3: string;
}

type UserParams = BasicCookie & {
  fid: string;
  lv: string;
};

interface User {
  phone?: string;
  alias?: string;
  enabled?: boolean;
  params?: UserParams;
  monitor?: MonitorConfig;
  mailing?: MailConfig;
  bark?: BarkConfig;
  webhook?: WebhookConfig;
  notifications?: NotificationConfig;
  schedule?: ScheduleConfig;
  multiAccount?: MultiAccountConfig;
  ai?: AiConfig;
  homeworkRadar?: HomeworkRadarConfig;
  imWatcher?: ImWatcherConfig;
  cqserver?: cqServerConfig;
}

interface CourseType {
  courseId: string;
  classId: string;
  cpi?: string;
  courseName?: string;
  teacherName?: string;
  ended?: boolean;
}

interface Activity {
  activeId: string;
  name?: string;
  courseId: string;
  classId: string;
  otherId: number;
  ifphoto?: number;
}

interface UserCookieType {
  name?: string;
  fid: string;
  pid: string;
  refer: string;
  _blank: string;
  t: boolean;
  vc3: string;
  _uid: string;
  _d: string;
  uf: string;
  lv: string;
  UID?: string;
}
