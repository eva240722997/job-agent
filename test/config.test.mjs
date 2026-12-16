import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { loadConfig, isExcludedCompany, dedupeKey, CONFIG_PATH } from '../lib/config.js';

const cfg = loadConfig(CONFIG_PATH);

test('the example config loads (npm test runs on it, never on your own targeting.json)', () => {
  assert.match(CONFIG_PATH, /targeting\.example\.json$/);
  assert.equal(cfg.candidate.name, 'Alex Doe');
  assert.equal(cfg.candidate.email, 'alex.doe@example.com');
  assert.equal(cfg.pay.hourly_floor, 60);
  assert.ok(cfg.mail.pitch.intro, 'the email pitch comes from config');
});

test('excluded companies match across spelling variants', () => {
  for (const name of [
    'Initech', 'Initech, Inc.', 'Ini-Tech Systems', 'INITECH',
    'Globex Corp', 'Globex Corporation', 'Globex-Corp LLC',
    'Acme Software', 'Acme Software Group',
  ]) assert.equal(isExcludedCompany(name, cfg), true, name);
});

test('other companies are not excluded', () => {
  for (const name of ['Oracle', 'Amazon Web Services', 'Acme Computing', 'Globex', 'Microsoft', '', null, undefined]) {
    assert.equal(isExcludedCompany(name, cfg), false, String(name));
  }
});

test('dedupe keys fold spelling variants but keep levels apart', () => {
  assert.equal(
    dedupeKey('Acme, Inc.', 'Sr. Site Reliability Engineer'),
    dedupeKey('ACME Inc', 'Senior SRE'),
  );
  assert.notEqual(dedupeKey('Acme', 'SRE II'), dedupeKey('Acme', 'Senior SRE'));
  assert.notEqual(dedupeKey('Acme', 'Cloud Engineer'), dedupeKey('Other', 'Cloud Engineer'));
});
