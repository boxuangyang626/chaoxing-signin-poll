import fs from 'fs';
import path from 'path';
import { resolveRuntimeReadPath, resolveRuntimeWritePath } from '../utils/storagePath';

export interface AttendanceLedgerEntry {
  activeId: string;
  accountKey: string;
  accountLabel: string;
  courseId: string;
  classId: string;
  courseName: string;
  signType: string;
  signedAt: string;
  status: 'success' | 'verified' | 'failed' | 'pending' | 'warning';
  verifyOutcome?: 'VERIFIED' | 'FALSE_SUCCESS' | 'INCONCLUSIVE';
  resultText: string;
  diagnosticHint?: string;
}

export interface CourseAttendanceSummary {
  courseId: string;
  courseName: string;
  totalCount: number;
  successCount: number;
  verifiedCount: number;
  failedCount: number;
  falseSuccessCount: number;
  attendanceRate: number;
  lastSignedAt: string;
  riskLevel: 'low' | 'medium' | 'high';
  riskHint: string;
}

export interface AttendanceLedgerOptions {
  filePath?: string;
  maxFileBytes?: number;
  maxInMemoryEntries?: number;
}

const DEFAULT_LEDGER_FILENAME = 'sign-history.jsonl';
const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024; // 2 MB 自动轮转
const DEFAULT_MAX_IN_MEMORY = 1000;

export class AttendanceLedger {
  private readonly customFilePath?: string;
  private readonly maxFileBytes: number;
  private readonly maxInMemoryEntries: number;
  private entries: AttendanceLedgerEntry[] = [];

  constructor(options: AttendanceLedgerOptions = {}) {
    this.customFilePath = options.filePath;
    this.maxFileBytes = Math.max(4096, options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES);
    this.maxInMemoryEntries = Math.max(50, options.maxInMemoryEntries ?? DEFAULT_MAX_IN_MEMORY);
    this.entries = this.loadFromDisk();
  }

  public getReadPath(): string {
    return this.customFilePath || resolveRuntimeReadPath(DEFAULT_LEDGER_FILENAME);
  }

  public getWritePath(): string {
    return this.customFilePath || resolveRuntimeWritePath(DEFAULT_LEDGER_FILENAME);
  }

  public reload(): void {
    this.entries = this.loadFromDisk();
  }

  private loadFromDisk(): AttendanceLedgerEntry[] {
    try {
      const p = this.getReadPath();
      if (!fs.existsSync(p)) return [];
      const raw = fs.readFileSync(p, 'utf8');
      const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
      const mergedByKey = new Map<string, AttendanceLedgerEntry>();
      for (const line of lines) {
        try {
          const item = JSON.parse(line);
          if (item && typeof item === 'object' && item.activeId && item.signedAt) {
            const entry = item as AttendanceLedgerEntry;
            const key = `${entry.accountKey || 'default'}:${entry.activeId}`;
            const prev = mergedByKey.get(key);
            if (prev) {
              mergedByKey.set(key, { ...prev, ...entry });
            } else {
              mergedByKey.set(key, entry);
            }
          }
        } catch {
          // 跳过单行损坏记录
        }
      }
      const parsed = Array.from(mergedByKey.values());
      if (parsed.length > this.maxInMemoryEntries) {
        return parsed.slice(parsed.length - this.maxInMemoryEntries);
      }
      return parsed;
    } catch {
      return [];
    }
  }

  private rotateIfNeeded(targetPath: string): void {
    try {
      if (!fs.existsSync(targetPath)) return;
      const stat = fs.statSync(targetPath);
      if (stat.size >= this.maxFileBytes) {
        const rotatedPath = `${targetPath}.1`;
        try {
          if (fs.existsSync(rotatedPath)) fs.unlinkSync(rotatedPath);
        } catch {
          // ignore
        }
        fs.renameSync(targetPath, rotatedPath);
      }
    } catch {
      // 忽略轮转异常
    }
  }

  public append(entry: AttendanceLedgerEntry): void {
    const normalized: AttendanceLedgerEntry = {
      ...entry,
      courseId: String(entry.courseId || '0').trim() || '0',
      courseName: String(entry.courseName || '').trim() || `课程 ${entry.courseId || '未知'}`,
      signedAt: entry.signedAt || new Date().toISOString(),
    };

    // 内存去重更新（例如同一活动先写入 success，后写入 verified/FALSE_SUCCESS）
    const existingIdx = this.entries.findIndex(
      (e) => e.accountKey === normalized.accountKey && e.activeId === normalized.activeId
    );
    if (existingIdx >= 0) {
      this.entries[existingIdx] = {
        ...this.entries[existingIdx],
        ...normalized,
      };
    } else {
      this.entries.push(normalized);
      if (this.entries.length > this.maxInMemoryEntries) {
        this.entries.splice(0, this.entries.length - this.maxInMemoryEntries);
      }
    }

    const writePath = this.getWritePath();
    try {
      fs.mkdirSync(path.dirname(writePath), { recursive: true });
      this.rotateIfNeeded(writePath);
      const line = `${JSON.stringify(normalized)}\n`;
      fs.appendFileSync(writePath, line, { encoding: 'utf8', mode: 0o600 });
    } catch {
      // 避免磁盘故障影响主签到流程
    }
  }

  public recordVerifyOutcome(params: {
    activeId: string;
    accountKey: string;
    courseId?: string;
    classId?: string;
    courseName?: string;
    signType?: string;
    outcome: 'VERIFIED' | 'FALSE_SUCCESS' | 'INCONCLUSIVE';
    detail?: string;
  }): void {
    const existing = this.entries.find(
      (e) => e.accountKey === params.accountKey && e.activeId === params.activeId
    );
    const status: AttendanceLedgerEntry['status'] =
      params.outcome === 'VERIFIED'
        ? 'verified'
        : params.outcome === 'FALSE_SUCCESS'
          ? 'warning'
          : existing?.status || 'success';

    this.append({
      activeId: params.activeId,
      accountKey: params.accountKey,
      accountLabel: existing?.accountLabel || params.accountKey,
      courseId: params.courseId || existing?.courseId || '0',
      classId: params.classId || existing?.classId || '0',
      courseName: params.courseName || existing?.courseName || `课程 ${params.courseId || '未知'}`,
      signType: params.signType || existing?.signType || '签到活动',
      signedAt: existing?.signedAt || new Date().toISOString(),
      status,
      verifyOutcome: params.outcome,
      resultText: params.detail || existing?.resultText || params.outcome,
      diagnosticHint:
        params.outcome === 'FALSE_SUCCESS'
          ? '签后二次核验发现服务端仍为未签状态（假成功），请立即手动补签！'
          : existing?.diagnosticHint,
    });
  }

  public getRecentEntries(limit = 200): AttendanceLedgerEntry[] {
    return this.entries
      .slice(-Math.max(1, limit))
      .sort((a, b) => Date.parse(b.signedAt) - Date.parse(a.signedAt));
  }

  public getCourseSummaries(): CourseAttendanceSummary[] {
    const byCourse = new Map<
      string,
      {
        courseId: string;
        courseName: string;
        totalCount: number;
        successCount: number;
        verifiedCount: number;
        failedCount: number;
        falseSuccessCount: number;
        lastSignedAt: string;
      }
    >();

    for (const item of this.entries) {
      const key = item.courseId && item.courseId !== '0' ? item.courseId : item.courseName;
      let acc = byCourse.get(key);
      if (!acc) {
        acc = {
          courseId: item.courseId,
          courseName: item.courseName,
          totalCount: 0,
          successCount: 0,
          verifiedCount: 0,
          failedCount: 0,
          falseSuccessCount: 0,
          lastSignedAt: item.signedAt,
        };
        byCourse.set(key, acc);
      }
      if (item.courseName && !item.courseName.startsWith('课程 ')) {
        acc.courseName = item.courseName;
      }
      if (Date.parse(item.signedAt) > Date.parse(acc.lastSignedAt)) {
        acc.lastSignedAt = item.signedAt;
      }

      acc.totalCount += 1;
      if (item.verifyOutcome === 'FALSE_SUCCESS' || item.status === 'warning') {
        acc.falseSuccessCount += 1;
      } else if (item.status === 'failed') {
        acc.failedCount += 1;
      } else if (item.status === 'verified' || item.verifyOutcome === 'VERIFIED') {
        acc.successCount += 1;
        acc.verifiedCount += 1;
      } else if (item.status === 'success') {
        acc.successCount += 1;
      }
    }

    return Array.from(byCourse.values())
      .map((row) => {
        const attendanceRate =
          row.totalCount > 0 ? Number(((row.successCount / row.totalCount) * 100).toFixed(1)) : 100;
        const abnormalCount = row.failedCount + row.falseSuccessCount;
        let riskLevel: 'low' | 'medium' | 'high' = 'low';
        let riskHint = '出勤稳定';
        if (row.falseSuccessCount > 0 || abnormalCount >= 2 || (row.totalCount >= 3 && attendanceRate < 80)) {
          riskLevel = 'high';
          riskHint =
            row.falseSuccessCount > 0
              ? `存在 ${row.falseSuccessCount} 次假成功告警，请重点复核`
              : `异常 ${abnormalCount} 次，出勤率偏低（${attendanceRate}%）`;
        } else if (abnormalCount === 1) {
          riskLevel = 'medium';
          riskHint = '近期有 1 次签到异常，建议留意学习通记录';
        }
        return {
          ...row,
          attendanceRate,
          riskLevel,
          riskHint,
        };
      })
      .sort((a, b) => {
        const rank = { high: 0, medium: 1, low: 2 };
        if (rank[a.riskLevel] !== rank[b.riskLevel]) {
          return rank[a.riskLevel] - rank[b.riskLevel];
        }
        return Date.parse(b.lastSignedAt) - Date.parse(a.lastSignedAt);
      });
  }
}
