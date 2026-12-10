#!/usr/bin/env node
/**
 * glossary 名称校验脚本
 *
 * 以 Dota 2 官方 datafeed 的 schinese name_loc 为唯一权威，
 * 比对 resources/dota-glossary/{items,abilities,heroes}.json，报告漂移。
 *
 * 用法：
 *   node scripts/verify-glossary-names.mjs            # 只检查，退出码 1 表示有漂移
 *   node scripts/verify-glossary-names.mjs --fix      # 自动把官方名写回 glossary
 *
 * CI：`.github/workflows/glossary-drift.yml`（每周一 + 改动 glossary 的 PR；
 *     PR 上仅提示，定时任务上失败告警）
 *
 * 规则（血泪教训，见记忆 #990）：
 *   - 官方有 name_loc  → 必须完全一致
 *   - 官方 name_loc 是英文原文（未翻译）→ glossary 也存英文，并标 untranslated
 *   - 官方没有该条目（内部/未上线物品）→ glossary 不得自造中文名
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const GLOSSARY = path.join(ROOT, 'resources', 'dota-glossary');

const FEEDS = {
  items: {
    url: 'https://www.dota2.com/datafeed/itemlist?language=schinese',
    pick: (d) => d?.result?.data?.itemabilities ?? [],
  },
  abilities: {
    url: 'https://www.dota2.com/datafeed/abilitylist?language=schinese',
    pick: (d) => d?.result?.data?.itemabilities ?? [],
  },
  heroes: {
    url: 'https://www.dota2.com/datafeed/herolist?language=schinese',
    pick: (d) => d?.result?.data?.heroes ?? [],
  },
};

const fix = process.argv.includes('--fix');

async function fetchJson(url) {
  const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0 dota2hub-glossary-check' } });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.json();
}

function isAscii(s) {
  return /^[\x00-\x7F]*$/.test(s ?? '');
}

async function main() {
  let drift = 0;
  const report = [];

  for (const [kind, feed] of Object.entries(FEEDS)) {
    const file = path.join(GLOSSARY, `${kind}.json`);
    const records = JSON.parse(await readFile(file, 'utf8'));
    const official = new Map();
    for (const row of feed.pick(await fetchJson(feed.url))) {
      if (row?.name) official.set(row.name, row);
    }

    let changed = 0;
    for (const rec of records) {
      const key = rec.internal_name ?? rec.id ?? '';
      if (rec.legacy) continue; // 已移除的旧物品，官方 datafeed 不收录，名称保留不校验
      const off = official.get(key);

      if (!off) {
        // 官方没有：不允许有自造中文名（内部物品常见）
        if (rec.chinese_name && rec.chinese_name !== key) {
          report.push(`[${kind}] ${key} 官方无此条目，但 glossary 有中文名「${rec.chinese_name}」`);
          drift++;
          if (fix) { rec.chinese_name = ''; rec.internal_only = true; changed++; }
        }
        continue;
      }

      const loc = (off.name_loc ?? '').trim();
      if (!loc) continue;

      const cur = (rec.chinese_name ?? '').trim();
      if (cur === loc) continue;

      // 官方名是英文 = Valve 未翻译，glossary 也应保留英文
      const note = isAscii(loc) ? '（官方未翻译，保留英文）' : '';
      report.push(`[${kind}] ${key}: 「${cur || '(空)'}」 → 「${loc}」${note}`);
      drift++;
      if (fix) {
        rec.chinese_name = loc;
        rec.source = `datafeed:${kind}:schinese`;
        rec.verified_at = new Date().toISOString().slice(0, 10);
        if (isAscii(loc)) rec.untranslated = true;
        changed++;
      }
    }

    if (fix && changed) {
      await writeFile(file, JSON.stringify(records, null, 2) + '\n', 'utf8');
      console.log(`✅ ${kind}.json 已更新 ${changed} 条`);
    }
  }

  if (!drift) {
    console.log('✅ glossary 与官方 datafeed 完全一致');
    return;
  }

  console.log(`\n发现 ${drift} 处漂移${fix ? '（已修复）' : '：'}`);
  for (const line of report) console.log('  ' + line);
  if (!fix) {
    console.log('\n加 --fix 可自动写回官方名。');
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('校验失败:', err.message);
  process.exitCode = 2;
});
