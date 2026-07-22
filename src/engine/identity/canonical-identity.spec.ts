import { canonicalIdentity } from './canonical-identity';
import type { LidMappingStore } from './lid-mapping-store.service';

function mappings(entries: Record<string, string | null> = {}): LidMappingStore {
  return {
    getCached: jest.fn((lid: string) => entries[lid]),
    resolveLid: jest.fn((jid: string) => entries[jid.split('@')[0]] ?? null),
    lidsForPhone: jest.fn(() => []),
    remember: jest.fn(),
  };
}

describe('canonicalIdentity', () => {
  it('normalizes a phone-addressed JID without consulting LID state', () => {
    const resolveLid = jest.fn();
    const store: LidMappingStore = {
      getCached: jest.fn(),
      resolveLid,
      lidsForPhone: jest.fn(() => []),
      remember: jest.fn(),
    };

    expect(canonicalIdentity('15551234567:12@s.whatsapp.net', store)).toEqual({
      canonicalJid: '15551234567@c.us',
      kind: 'person',
      resolution: 'phone-resolved',
    });
    expect(resolveLid).not.toHaveBeenCalled();
  });

  it('uses the persisted mapping for a known LID', () => {
    expect(canonicalIdentity('12345@lid', mappings({ '12345': '15551234567' }))).toEqual({
      canonicalJid: '15551234567@c.us',
      kind: 'person',
      resolution: 'phone-resolved',
    });
  });

  it('asks the store about the bare lid, without its device suffix', () => {
    const resolveLid = jest.fn((jid: string) => (jid === '12345@lid' ? '15551234567' : null));
    expect(canonicalIdentity('12345:7@lid', { resolveLid }).canonicalJid).toBe('15551234567@c.us');
    expect(resolveLid).toHaveBeenCalledWith('12345@lid');
  });

  it('does not trust a cache-only (unreported) mapping the store withholds from resolveLid', () => {
    // getCached would answer, but resolveLid is the trusted view: alias authorization and candidate
    // expansion use only reported mappings.
    const store: LidMappingStore = {
      getCached: jest.fn(() => '15551234567'),
      resolveLid: jest.fn(() => null),
      lidsForPhone: jest.fn(() => []),
      remember: jest.fn(),
    };
    expect(canonicalIdentity('12345@lid', store)).toEqual({
      canonicalJid: '12345@lid',
      kind: 'person',
      resolution: 'lid-unresolved',
    });
  });

  it('keeps an unknown LID as a first-class unresolved identity', () => {
    expect(canonicalIdentity('12345:7@lid', mappings())).toEqual({
      canonicalJid: '12345@lid',
      kind: 'person',
      resolution: 'lid-unresolved',
    });
  });

  it('does not label groups, broadcasts, or unknown ids as phone-resolved people', () => {
    expect(canonicalIdentity('group-1@g.us')).toEqual({
      canonicalJid: 'group-1@g.us',
      kind: 'group',
      resolution: 'not-applicable',
    });
    expect(canonicalIdentity('status@broadcast')).toEqual({
      canonicalJid: 'status@broadcast',
      kind: 'broadcast',
      resolution: 'not-applicable',
    });
    expect(canonicalIdentity('not-a-jid')).toEqual({
      canonicalJid: 'not-a-jid',
      kind: 'unknown',
      resolution: 'not-applicable',
    });
  });
});
