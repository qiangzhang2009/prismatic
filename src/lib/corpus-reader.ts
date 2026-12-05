/**
 * Prismatic — Corpus Reader
 * 递归读取 corpus 目录下所有文件（含子目录）
 * 替代 v3/v4 中重复的 3 处 non-recursive read
 *
 * 用途：charlie-munger/texts/2023/2023_xxx.md 等嵌套结构
 */

import * as fs from 'fs';
import * as path from 'path';
import type { CorpusFile } from './distillation-l1-intelligence';

const MAX_FILE_BYTES = 8 * 1024 * 1024;   // 8MB 单文件上限，避免 OOM
const MAX_TOTAL_BYTES = 200 * 1024 * 1024; // 200MB 总量上限
const TEXT_EXT_RE = /\.(txt|md|markdown|html?|json|yaml|yml|csv|tsv|xml|log|pdf|tex|epub|opf)$/i;

export interface ReadCorpusOptions {
  /** 单文件 size 限制（默认 8MB） */
  maxFileBytes?: number;
  /** 总量限制（默认 200MB） */
  maxTotalBytes?: number;
  /** 文件扩展名过滤（默认 text-like） */
  allowedExtensions?: RegExp;
  /** 跳过隐藏文件 (.git, .DS_Store) */
  skipHidden?: boolean;
}

/**
 * 递归读取 corpus 目录下所有匹配文件
 * 返回的 filename 保留相对路径（如 '2023/transcript.md'）
 * 排序：按相对路径字母序
 */
export function readCorpusFiles(
  corpusDir: string,
  opts: ReadCorpusOptions = {}
): CorpusFile[] {
  const maxFile = opts.maxFileBytes ?? MAX_FILE_BYTES;
  const maxTotal = opts.maxTotalBytes ?? MAX_TOTAL_BYTES;
  const extRe = opts.allowedExtensions ?? TEXT_EXT_RE;
  const skipHidden = opts.skipHidden ?? true;

  const files: CorpusFile[] = [];
  let totalBytes = 0;

  function walk(dir: string, relBase: string) {
    if (!fs.existsSync(dir)) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      console.warn(`[corpus-reader] cannot read ${dir}: ${(err as Error).message}`);
      return;
    }

    // Sort: directories first, then files
    entries.sort((a, b) => {
      if (a.isDirectory() && !b.isDirectory()) return -1;
      if (!a.isDirectory() && b.isDirectory()) return 1;
      return a.name.localeCompare(b.name);
    });

    for (const entry of entries) {
      if (skipHidden && entry.name.startsWith('.')) continue;

      const fp = path.join(dir, entry.name);
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;

      if (entry.isDirectory()) {
        walk(fp, rel);
      } else if (entry.isFile()) {
        if (!extRe.test(entry.name)) continue;
        let stat: fs.Stats;
        try {
          stat = fs.statSync(fp);
        } catch (err) {
          console.warn(`[corpus-reader] stat failed for ${fp}: ${(err as Error).message}`);
          continue;
        }
        if (stat.size > maxFile) {
          console.warn(`[corpus-reader] skip ${rel}: ${(stat.size / 1024 / 1024).toFixed(1)}MB > ${(maxFile / 1024 / 1024).toFixed(0)}MB limit`);
          continue;
        }
        if (totalBytes + stat.size > maxTotal) {
          console.warn(`[corpus-reader] stop at ${rel}: total ${(totalBytes / 1024 / 1024).toFixed(0)}MB > limit`);
          return;
        }
        try {
          const content = fs.readFileSync(fp, 'utf-8');
          files.push({
            filename: rel,
            filepath: fp,
            content,
            size: stat.size,
            lastModified: stat.mtime.toISOString(),
          });
          totalBytes += stat.size;
        } catch (err) {
          console.warn(`[corpus-reader] read failed for ${fp}: ${(err as Error).message}`);
        }
      }
    }
  }

  walk(corpusDir, '');
  return files;
}

/**
 * 简化版：只统计大小 + 文件数（不读 content，OOM-safe）
 */
export function corpusStats(corpusDir: string): { bytes: number; files: number; error?: string } {
  let bytes = 0;
  let files = 0;
  let error: string | undefined;
  function walk(dir: string) {
    if (!fs.existsSync(dir)) {
      error = `directory not found: ${dir}`;
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      error = (err as Error).message;
      return;
    }
    for (const entry of entries) {
      const fp = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(fp);
      else if (entry.isFile()) {
        try {
          const stat = fs.statSync(fp);
          bytes += stat.size;
          files++;
        } catch {}
      }
    }
  }
  walk(corpusDir);
  return { bytes, files, error };
}
