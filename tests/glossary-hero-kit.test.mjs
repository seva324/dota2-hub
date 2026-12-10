import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderMarkdown } from '../scripts/sync-dota-translation-glossary.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GLOSSARY = path.join(ROOT, 'resources', 'dota-glossary');

async function readJson(...segments) {
  return JSON.parse(await readFile(path.join(...segments), 'utf8'));
}

test('glossary contains the official Bex & Bogg hero entry', async () => {
  const heroes = await readJson(GLOSSARY, 'heroes.json');
  const hero = heroes.find((item) => item.internal_name === 'npc_dota_hero_bex');

  assert.ok(hero, 'heroes.json 缺少 npc_dota_hero_bex');
  assert.equal(hero.id, 150);
  assert.equal(hero.english_name, 'Bex & Bogg');
  assert.equal(hero.chinese_name, '贝格至友');
  assert.ok(hero.english_aliases.includes('Bex'));
  assert.ok(hero.chinese_aliases.includes('小贝'));
});

test('glossary contains the official chinese names for every Bex & Bogg ability', async () => {
  const abilities = await readJson(GLOSSARY, 'abilities.json');
  const bexAbilities = abilities.filter((item) => item.hero_internal_name === 'npc_dota_hero_bex');
  const pairs = Object.fromEntries(bexAbilities.map((item) => [item.internal_name, item.chinese_name]));

  assert.deepEqual(pairs, {
    bex_cosmic_horrors: '寰宇魔物',
    bex_eldritch_grasp: '邪异之握',
    bex_shriek: '舒格斯尖啸',
    bex_tendril: '彼端触须',
    bex_howling_mass: '神嚎之沌',
    bex_engorge: '鲸吞',
    bex_madness: '疯狂之渊',
  });
  for (const ability of bexAbilities) assert.equal(ability.hero_chinese_name, '贝格至友');
});

test('hero kit keeps ability descriptions, upgrades and talents for Bex & Bogg', async () => {
  const kit = await readJson(GLOSSARY, 'hero-kits', 'bex-and-bogg.json');

  assert.equal(kit.chinese_name, '贝格至友');
  assert.equal(kit.english_name, 'Bex & Bogg');
  assert.equal(kit.abilities.length, 7);
  assert.equal(kit.talents.length, 8);

  const madness = kit.abilities.find((ability) => ability.internal_name === 'bex_madness');
  assert.equal(madness.is_innate, true);
  assert.match(madness.chinese_description, /疯狂值/);

  const tendril = kit.abilities.find((ability) => ability.internal_name === 'bex_tendril');
  assert.equal(tendril.granted_by, 'aghanims_scepter');

  const horrors = kit.abilities.find((ability) => ability.internal_name === 'bex_cosmic_horrors');
  assert.equal(horrors.has_shard_upgrade, true);
  assert.ok(horrors.shard.chinese.includes('低阶寰宇魔物'));

  for (const talent of kit.talents) {
    assert.ok(talent.english_name, `天赋 ${talent.internal_name} 缺少英文名`);
    assert.ok(talent.chinese_name, `天赋 ${talent.internal_name} 缺少中文名`);
    assert.ok([10, 15, 20, 25].includes(talent.level));
  }
});

test('renderMarkdown renders hero kit sections next to the name tables', async () => {
  const [terms, heroes, items, abilities] = await Promise.all([
    readJson(GLOSSARY, 'terms.json'),
    readJson(GLOSSARY, 'heroes.json'),
    readJson(GLOSSARY, 'items.json'),
    readJson(GLOSSARY, 'abilities.json'),
  ]);
  const kit = await readJson(GLOSSARY, 'hero-kits', 'bex-and-bogg.json');
  const markdown = renderMarkdown({ terms, heroes, items, abilities }, [kit]);

  assert.match(markdown, /## 英雄技能与天赋（1）/);
  assert.match(markdown, /### 贝格至友 \/ Bex & Bogg/);
  assert.match(markdown, /#### 寰宇魔物 \/ Cosmic Horrors/);
  assert.match(markdown, /#### 疯狂之渊 \/ Mouth of Madness（先天技能）/);
  assert.match(markdown, /\*\*天赋\*\*/);
  assert.match(markdown, /special_bonus_unique_bex_madness_debuff_duration/);
});
