#!/usr/bin/env node
/**
 * 把单个英雄并入 glossary（英雄名 + 技能名 + 技能描述 + 天赋），不重跑全量同步。
 *
 * 数据源：Dota 2 官方 datafeed（herodata，英文 + 简体中文）。
 * 产出：
 *   - resources/dota-glossary/heroes.json   新增/更新英雄条目
 *   - resources/dota-glossary/abilities.json 新增/更新该英雄全部技能条目
 *   - resources/dota-glossary/hero-kits/<slug>.json 技能描述/数值/升级/天赋
 *   - resources/dota-glossary/metadata.json 计数
 *   - docs/dota-translation-glossary.md      重新渲染（复用 sync 脚本的渲染器）
 *
 * 用法：
 *   node scripts/glossary-upsert-hero.mjs --hero 150
 *   node scripts/glossary-upsert-hero.mjs --hero 150 --dry-run
 *   node scripts/glossary-upsert-hero.mjs --hero 150 --no-doc   # 只写 JSON，不动文档
 *
 * 说明：
 *   - 技能类型取官方 datafeed 的 type 字段（0 基础 / 1 终极 / 2 天赋 / 3 属性），
 *     behavior 的 1<<49 位为先天技能（innate）。
 *   - 先天技能、魔晶/神杖升级与「神杖/魔晶授予技能」全部取自 abilitydata 的
 *     ability_is_innate / ability_has_shard / ability_has_scepter / ability_is_granted_by_scepter 等官方字段。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import manualAliases from '../resources/dota-glossary/manual-aliases.mjs';
import { renderMarkdown } from './sync-dota-translation-glossary.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'resources', 'dota-glossary');
const KIT_DIR = path.join(DATA_DIR, 'hero-kits');
const DOC_PATH = path.join(ROOT, 'docs', 'dota-translation-glossary.md');
const OFFICIAL_BASE = 'https://www.dota2.com/datafeed';
const INNATE_BEHAVIOR_BIT = 1n << 49n;

const ABILITY_TYPE_NAMES = { 0: 'basic', 1: 'ultimate', 2: 'talent', 3: 'attribute' };

function parseArgs(argv) {
  const out = {};
  const rest = argv.slice(2);
  for (let index = 0; index < rest.length; index += 1) {
    const raw = rest[index];
    if (!raw.startsWith('--')) continue;
    const body = raw.slice(2);
    const eq = body.indexOf('=');
    if (eq !== -1) {
      out[body.slice(0, eq)] = body.slice(eq + 1);
      continue;
    }
    const next = rest[index + 1];
    if (next && !next.startsWith('--')) {
      out[body] = next;
      index += 1;
      continue;
    }
    out[body] = true;
  }
  return out;
}

async function fetchJson(url) {
  const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0 dota2hub-glossary-upsert' } });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.json();
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function uniqueAliases(values = []) {
  const seen = new Set();
  const out = [];
  for (const value of values) {
    const text = String(value || '').trim();
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
  }
  return out;
}

function normalizeKey(value = '') {
  return String(value || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[’']/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

function findManual(group = {}, ...candidates) {
  const keys = Object.keys(group || {});
  for (const key of keys) {
    const normalizedKey = normalizeKey(key);
    for (const candidate of candidates) {
      if (candidate && normalizedKey === normalizeKey(candidate)) return { key, entry: group[key] };
    }
  }
  return null;
}

function formatNumbers(values = []) {
  const nums = (Array.isArray(values) ? values : [])
    .map((value) => Number(value))
    .filter((value) => Number.isFinite(value))
    .map((value) => String(Number(value.toFixed(3))));
  return nums.join('/');
}

function pickSpecialValue(ability, name) {
  const row = (ability?.special_values || []).find((item) => item.name === name);
  return row?.values_float || row?.values || [];
}

function isInnate(ability) {
  try {
    return (BigInt(String(ability?.behavior ?? '0')) & INNATE_BEHAVIOR_BIT) !== 0n;
  } catch {
    return false;
  }
}

function slugify(englishName = '') {
  return String(englishName)
    .replace(/&/g, 'and')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function buildKitAbility(abilityEn, abilityZh, abilityData) {
  const zhByIndex = new Map((abilityZh?.notes_loc || []).map((note, index) => [index, note]));
  const notes = (abilityEn?.notes_loc || [])
    .map((english, index) => ({ english: String(english || '').trim(), chinese: String(zhByIndex.get(index) || '').trim() }))
    .filter((note) => note.english || note.chinese);

  const zhValuesByName = new Map((abilityZh?.special_values || []).map((row) => [row.name, row]));
  const values = (abilityEn?.special_values || [])
    .filter((row) => String(row.heading_loc || '').trim())
    .map((row) => ({
      name: row.name,
      heading: String(row.heading_loc || '').replace(/<[^>]+>/g, '').trim(),
      heading_zh: String(zhValuesByName.get(row.name)?.heading_loc || '').replace(/<[^>]+>/g, '').trim(),
      values: (row.values_float || row.values || []).map((value) => Number(value)),
    }))
    .filter((row) => row.values.length);

  const cooldown = pickSpecialValue(abilityEn, 'AbilityCooldown');
  const mana = pickSpecialValue(abilityEn, 'AbilityManaCost');
  const castRange = pickSpecialValue(abilityEn, 'AbilityCastRange');
  const grantedByScepter = Boolean(abilityData?.ability_is_granted_by_scepter);
  const grantedByShard = Boolean(abilityData?.ability_is_granted_by_shard);

  return {
    id: Number(abilityEn?.id || abilityZh?.id || 0),
    internal_name: String(abilityEn?.name || abilityZh?.name || ''),
    english_name: String(abilityEn?.name_loc || '').trim(),
    chinese_name: String(abilityZh?.name_loc || '').trim(),
    type: Number(abilityEn?.type ?? 0),
    type_name: ABILITY_TYPE_NAMES[Number(abilityEn?.type ?? 0)] || 'basic',
    is_innate: Boolean(abilityData?.ability_is_innate) || isInnate(abilityEn),
    granted_by: grantedByScepter ? 'aghanims_scepter' : grantedByShard ? 'aghanims_shard' : '',
    has_shard_upgrade: Boolean(abilityData?.ability_has_shard),
    has_scepter_upgrade: Boolean(abilityData?.ability_has_scepter),
    english_description: String(abilityEn?.desc_loc || '').trim(),
    chinese_description: String(abilityZh?.desc_loc || '').trim(),
    english_lore: String(abilityEn?.lore_loc || '').trim(),
    chinese_lore: String(abilityZh?.lore_loc || '').trim(),
    cooldown: formatNumbers(cooldown),
    mana_cost: formatNumbers(mana),
    cast_range: formatNumbers(castRange),
    shard: {
      english: String(abilityEn?.shard_loc || '').trim(),
      chinese: String(abilityZh?.shard_loc || '').trim(),
    },
    scepter: {
      english: String(abilityEn?.scepter_loc || '').trim(),
      chinese: String(abilityZh?.scepter_loc || '').trim(),
    },
    notes,
    values,
  };
}

function buildKit(heroEn, heroZh, heroRecord, abilitiesRecord) {
  const talents = (heroEn.talents || []).map((talent, index) => {
    const zh = (heroZh.talents || [])[index] || {};
    return {
      internal_name: String(talent.name || ''),
      english_name: String(talent.name_loc || '').trim(),
      chinese_name: String(zh.name_loc || '').trim(),
      level: 10 + Math.floor(index / 2) * 5,
    };
  });

  return {
    schema_version: 1,
    hero_id: Number(heroEn.id),
    internal_name: String(heroEn.name || ''),
    english_name: heroRecord.english_name,
    chinese_name: heroRecord.chinese_name,
    aliases: {
      english: heroRecord.english_aliases,
      chinese: heroRecord.chinese_aliases,
    },
    generated_at: new Date().toISOString(),
    sources: [
      `${OFFICIAL_BASE}/herodata?language=english&hero_id=${heroEn.id}`,
      `${OFFICIAL_BASE}/herodata?language=schinese&hero_id=${heroEn.id}`,
    ],
    stats: {
      primary_attr: Number(heroEn.primary_attr),
      str_base: heroEn.str_base,
      str_gain: heroEn.str_gain,
      agi_base: heroEn.agi_base,
      agi_gain: heroEn.agi_gain,
      int_base: heroEn.int_base,
      int_gain: heroEn.int_gain,
      damage_min: heroEn.damage_min,
      damage_max: heroEn.damage_max,
      armor: heroEn.armor,
      movement_speed: heroEn.movement_speed,
      attack_range: heroEn.attack_range,
      attack_rate: heroEn.attack_rate,
      complexity: heroEn.complexity,
      max_health: heroEn.max_health,
      max_mana: heroEn.max_mana,
    },
    hype: {
      english: String(heroEn.hype_loc || '').trim(),
      chinese: String(heroZh.hype_loc || '').trim(),
    },
    lore: {
      english: String(heroEn.bio_loc || '').trim(),
      chinese: String(heroZh.bio_loc || '').trim(),
    },
    abilities: abilitiesRecord,
    talents,
  };
}

function mergeSorted(list, record, getKey) {
  const key = getKey(record);
  const next = list.filter((item) => getKey(item) !== key);
  next.push(record);
  return next;
}

function sortHeroes(heroes) {
  return heroes.sort((a, b) => a.english_name.localeCompare(b.english_name, 'en'));
}

function sortAbilities(abilities) {
  return abilities.sort((a, b) => {
    const byHero = a.hero_english_name.localeCompare(b.hero_english_name, 'en');
    return byHero || a.english_name.localeCompare(b.english_name, 'en');
  });
}

async function main() {
  const args = parseArgs(process.argv);
  const heroId = Number(args.hero);
  if (!Number.isFinite(heroId) || heroId <= 0) {
    throw new Error('缺少 --hero=<hero_id>，例如 --hero=150');
  }
  const dryRun = Boolean(args['dry-run']);

  const [heroEnData, heroZhData] = await Promise.all([
    fetchJson(`${OFFICIAL_BASE}/herodata?language=english&hero_id=${heroId}`),
    fetchJson(`${OFFICIAL_BASE}/herodata?language=schinese&hero_id=${heroId}`),
  ]);
  const heroEn = heroEnData?.result?.data?.heroes?.[0];
  const heroZh = heroZhData?.result?.data?.heroes?.[0];
  if (!heroEn || !heroZh) throw new Error(`herodata 未返回 hero_id=${heroId} 的数据`);
  if (!heroEn.name_loc || !heroZh.name_loc) throw new Error(`hero_id=${heroId} 缺少官方名称`);

  const heroesPath = path.join(DATA_DIR, 'heroes.json');
  const abilitiesPath = path.join(DATA_DIR, 'abilities.json');
  const itemsPath = path.join(DATA_DIR, 'items.json');
  const termsPath = path.join(DATA_DIR, 'terms.json');
  const metadataPath = path.join(DATA_DIR, 'metadata.json');

  const heroes = readJson(heroesPath);
  const abilities = readJson(abilitiesPath);
  const items = readJson(itemsPath);
  const terms = readJson(termsPath);
  const metadata = readJson(metadataPath);

  const manual = findManual(manualAliases.heroes, heroEn.name, heroEn.name_loc, heroEn.name_english_loc);
  const existingHero = heroes.find((hero) => hero.internal_name === heroEn.name);
  const preferredChinese = String(manual?.entry?.preferred_chinese_name || '').trim();
  const chineseName = preferredChinese || String(heroZh.name_loc).trim();
  const heroRecord = {
    id: Number(heroEn.id),
    internal_name: String(heroEn.name),
    english_name: String(heroEn.name_loc).trim(),
    chinese_name: chineseName,
    english_aliases: uniqueAliases([
      ...(existingHero?.english_aliases || []),
      ...(manual?.entry?.english_aliases || []),
    ]),
    chinese_aliases: uniqueAliases([
      ...(preferredChinese && preferredChinese !== heroZh.name_loc ? [String(heroZh.name_loc).trim()] : []),
      ...(existingHero?.chinese_aliases || []),
      ...(manual?.entry?.chinese_aliases || []),
    ]),
  };

  const abilityRefs = [
    ...(heroZh.abilities || []),
    ...(heroZh.facet_abilities || []),
  ].filter((ability) => {
    const name = String(ability?.name || '');
    if (!name) return false;
    if (ability?.is_item) return false;
    if (name.startsWith('special_bonus_')) return false;
    if (name === 'attribute_bonus') return false;
    if (Number(ability?.type) === 2) return false;
    return true;
  });

  const abilityEnByName = new Map((heroEn.abilities || []).map((ability) => [ability.name, ability]));
  const abilityZhByName = new Map([
    ...(heroZh.abilities || []),
    ...(heroZh.facet_abilities || []),
  ].map((ability) => [ability.name, ability]));
  const abilityEnFacet = new Map((heroEn.facet_abilities || []).map((ability) => [ability.name, ability]));

  const abilityDataByName = new Map();
  await Promise.all(
    Array.from(new Set(abilityRefs.map((ref) => String(ref.id)).filter(Boolean))).map(async (abilityId) => {
      const data = await fetchJson(`${OFFICIAL_BASE}/abilitydata?language=english&ability_id=${abilityId}`);
      const ability = data?.result?.data?.abilities?.[0];
      if (ability) abilityDataByName.set(String(ability.name), ability);
    }),
  );

  const records = [];
  const kitAbilities = [];
  const seen = new Set();
  for (const ref of abilityRefs) {
    const name = String(ref.name);
    if (seen.has(name)) continue;
    seen.add(name);
    const abilityEn = abilityEnByName.get(name) || abilityEnFacet.get(name);
    const abilityZh = abilityZhByName.get(name);
    if (!abilityEn || !abilityZh) continue;
    const englishName = String(abilityEn.name_loc || '').trim();
    const zhName = String(abilityZh.name_loc || '').trim();
    if (!englishName || !zhName) continue;
    const manualAbility = findManual(manualAliases.abilities, abilityEn.name, englishName);
    const abilityPreferred = String(manualAbility?.entry?.preferred_chinese_name || '').trim();

    records.push({
      id: Number(ref.id || abilityEn.id),
      internal_name: name,
      hero_id: Number(heroEn.id),
      hero_internal_name: String(heroEn.name),
      hero_english_name: heroRecord.english_name,
      hero_chinese_name: heroRecord.chinese_name,
      english_name: englishName,
      chinese_name: abilityPreferred || zhName,
      english_aliases: uniqueAliases(manualAbility?.entry?.english_aliases || []),
      chinese_aliases: uniqueAliases([
        ...(abilityPreferred && abilityPreferred !== zhName ? [zhName] : []),
        ...(manualAbility?.entry?.chinese_aliases || []),
      ]),
    });

    kitAbilities.push(buildKitAbility(abilityEn, abilityZh, abilityDataByName.get(name)));
  }

  // 英雄/技能改名或删除时，先清掉该英雄的旧技能条目，再写入最新集合。
  const keepKeys = new Set(records.map((record) => record.internal_name));
  let nextAbilities = abilities.filter(
    (ability) => ability.hero_id !== Number(heroEn.id) || keepKeys.has(ability.internal_name),
  );
  for (const record of records) {
    nextAbilities = mergeSorted(nextAbilities, record, (item) => item.internal_name);
  }

  const nextHeroes = sortHeroes(mergeSorted(heroes, heroRecord, (item) => item.internal_name));
  const sortedAbilities = sortAbilities(nextAbilities);
  const kit = buildKit(heroEn, heroZh, heroRecord, kitAbilities);
  const kitPath = path.join(KIT_DIR, `${slugify(heroRecord.english_name)}.json`);

  console.log(`hero: ${heroRecord.chinese_name} / ${heroRecord.english_name} (${heroRecord.internal_name})`);
  console.log(`abilities: ${kitAbilities.length} -> ${records.map((record) => record.chinese_name).join('、')}`);
  console.log(`talents: ${kit.talents.length}`);
  console.log(`kit: ${path.relative(ROOT, kitPath)}`);

  if (dryRun) {
    console.log('dry-run：未写入任何文件');
    return;
  }

  writeJson(kitPath, kit);
  writeJson(heroesPath, nextHeroes);
  writeJson(abilitiesPath, sortedAbilities);

  const heroKitFiles = fs.readdirSync(KIT_DIR).filter((name) => name.endsWith('.json'));
  writeJson(metadataPath, {
    ...metadata,
    generated_at: new Date().toISOString(),
    counts: {
      terms: terms.length,
      heroes: nextHeroes.length,
      items: items.length,
      abilities: sortedAbilities.length,
      heroKits: heroKitFiles.length,
    },
  });

  if (!args['no-doc']) {
    const heroKits = heroKitFiles
      .map((name) => readJson(path.join(KIT_DIR, name)))
      .sort((a, b) => String(a.english_name).localeCompare(String(b.english_name), 'en'));
    const markdown = renderMarkdown({ terms, heroes: nextHeroes, items, abilities: sortedAbilities }, heroKits);
    fs.writeFileSync(DOC_PATH, `${markdown}\n`, 'utf8');
    console.log(`docs: ${path.relative(ROOT, DOC_PATH)}`);
  }
}

main().catch((error) => {
  console.error(error?.stack || String(error));
  process.exitCode = 1;
});
