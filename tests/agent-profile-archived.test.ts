import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { compose } from '../src/composition.js';
import type { AppConfig } from '../src/config/schema.js';
import type { Services } from '../src/composition.js';
import type { Entity } from '../src/domain/types.js';

/**
 * Regression: an agent ended up with two Soul pairs. Archiving the stale pair
 * bumped its updated_at, so get_soul / agent_bootstrap served the archived
 * Soul again, and update_soul wrote the Czech text into the archived record.
 * Profile selection must ignore archived records and pair Czech with the exact
 * English record it translates.
 */
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

async function setup(): Promise<Services> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'universal-memory-agent-archived-')); roots.push(root);
  const config: AppConfig = {
    name: 'Agent Profile Archived Test', vault_root: path.join(root, 'vault'), read_only: false, audit_dir: path.join(root, 'state', 'audit'),
    transport: 'stdio', http: { bind: '127.0.0.1', port: 3333, allowed_origins: [], bearer_token_env: 'TEST_TOKEN' },
    routing: {
      memory: { backend: 'markdown', path: '03 Knowledge/{slug}.md' },
      note: { backend: 'markdown', path: '03 Knowledge/{slug}.md' },
      person: { backend: 'markdown', path: 'People/{slug}.md' },
      project: { backend: 'markdown', path: '02 Projects/{slug}/index.md' },
      inbox: { backend: 'markdown', path: '01 Inbox/{date}-{slug}.md' },
      source: { backend: 'markdown', path: 'Sources/{provider}/{date}-{slug}.md' },
    },
  };
  return compose(config);
}

const hash = (value: string): string => `sha256:${createHash('sha256').update(value).digest('hex')}`;
const tick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 15));
const OLD = { machine_en: 'Old soul, English.', human_cs: 'Stará soul, česky.' };
const NEW = { machine_en: 'New soul, English.', human_cs: 'Nová soul, česky.' };

interface Soul { id: string; machine_en: string; human_cs: string; revision: string; translation_revision: string }
interface Issue { code: string; message: string }

async function soulRecords(services: Services, type: string): Promise<Entity[]> {
  return (await services.memory.search({ types: [type], limit: 200 })).filter(e => e.metadata.agent_id === 'heliet');
}

async function addSecondSoulPair(services: Services): Promise<{ en: Entity; cs: Entity }> {
  const shared = { agent_id: 'heliet', component_key: 'soul', canonical_language: 'en', component_version: 1, canonical_hash: hash(NEW.machine_en), translation_version: 1 };
  const en = await services.memory.create({ type: 'agent_soul', title: 'Heliet Soul', content: NEW.machine_en, metadata: { ...shared, representation: 'en' } });
  const cs = await services.memory.create({ type: 'agent_soul_cs', title: 'Heliet Soul', content: NEW.human_cs, metadata: { ...shared, representation: 'cs' } });
  return { en, cs };
}

describe('agent profiles ignore archived components', () => {
  it('keeps serving and updating the active Soul after the stale pair is archived', async () => {
    const services = await setup();
    await services.agents.create({ agent_id: 'heliet', name: 'Heliet', machine_en: 'You are Heliet.', human_cs: 'Jsi Heliet.', soul: OLD });
    const [oldEn] = await soulRecords(services, 'agent_soul');
    const [oldCs] = await soulRecords(services, 'agent_soul_cs');
    await tick();
    const fresh = await addSecondSoulPair(services);

    const before = await services.agents.validate('heliet') as { valid: boolean; issues: Issue[] };
    expect(before.valid).toBe(false);
    expect(before.issues.filter(i => i.code === 'DUPLICATE_ACTIVE_COMPONENT').map(i => i.message).join('\n'))
      .toMatch(/agent_soul records for soul[\s\S]*agent_soul_cs records for soul/);

    await tick();
    await services.memory.archive(oldEn!.metadata.id, oldEn!.revision);
    await services.memory.archive(oldCs!.metadata.id, oldCs!.revision);

    const soul = await services.agents.soul('heliet') as Soul;
    expect(soul.id).toBe(fresh.en.metadata.id);
    expect(soul.machine_en.trim()).toBe(NEW.machine_en);
    expect(soul.human_cs.trim()).toBe(NEW.human_cs);

    const boot = await services.agents.bootstrap('heliet') as { machine_context: string };
    expect(boot.machine_context).toContain(NEW.machine_en);
    expect(boot.machine_context).not.toContain(OLD.machine_en);

    await services.agents.updateSoul('heliet', { machine_en: 'Updated soul.', human_cs: 'Upravená soul.', expected_revision: soul.revision });
    expect((await services.memory.get(fresh.en.metadata.id)).content.trim()).toBe('Updated soul.');
    expect((await services.memory.get(fresh.cs.metadata.id)).content.trim()).toBe('Upravená soul.');
    expect((await services.memory.get(oldEn!.metadata.id)).content.trim()).toBe(OLD.machine_en);
    expect((await services.memory.get(oldCs!.metadata.id)).content.trim()).toBe(OLD.human_cs);

    expect(await services.agents.translationStatus('heliet')).toMatchObject({ synchronized: true, issues: [] });
    expect(await services.agents.validate('heliet')).toMatchObject({ valid: true, issues: [] });
  });

  it('pairs the Czech record that matches the English hash and version', async () => {
    const services = await setup();
    await services.agents.create({ agent_id: 'heliet', name: 'Heliet', machine_en: 'You are Heliet.', human_cs: 'Jsi Heliet.', soul: OLD });
    const [oldCs] = await soulRecords(services, 'agent_soul_cs');
    await tick();
    // A newer Czech record for the same key that translates a different English text.
    await services.memory.create({ type: 'agent_soul_cs', title: 'Heliet Soul', content: 'Cizí překlad.', metadata: {
      agent_id: 'heliet', component_key: 'soul', canonical_language: 'en', component_version: 9, canonical_hash: hash('something else'), representation: 'cs', translation_version: 9,
    } });
    const soul = await services.agents.soul('heliet') as Soul;
    expect(soul.human_cs.trim()).toBe(OLD.human_cs);
    expect(soul.translation_revision).toBe(oldCs!.revision);
  });
});
