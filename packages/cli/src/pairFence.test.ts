// A second organization stamps a rules tag older builds refuse, so older readers hold it back.

import { describe, it, expect } from 'vitest';
import { formingPairBlocker, type PairCheckDeps } from './context.js';
import {
  FOLDER_RULES_SUPPORTED,
  TWO_ORGANIZATIONS_REPORT_ROW,
  reportSupportsScope,
  type InstallLookup,
} from './folderRulesSupport.js';
import { resolveDaemonConfig, type SettingsReport } from './settings.js';

const report = (rows: { name: string; value: string }[]): SettingsReport => ({
  startedAtMs: 1,
  settings: rows.map((r) => ({ ...r, source: 'default' as const })),
});
const alive = { state: 'alive', writtenAtMs: 1, ageMs: 1 } as const;
const thisBuild = report(resolveDaemonConfig({}).rows);
const noInstall: InstallLookup = {
  onPath: () => undefined,
  autostart: () => undefined,
  versionOf: () => undefined,
};

function deps(over: Partial<PairCheckDeps>): PairCheckDeps {
  return {
    lookup: noInstall,
    report: () => Promise.resolve(thisBuild),
    heartbeat: () => Promise.resolve(alive),
    ...over,
  };
}

describe('the fence on storing one account in two organizations', () => {
  it('a daemon of this build writes the row the check reads', () => {
    expect(reportSupportsScope(thisBuild, 'organizations')).toBe(true);
    expect(thisBuild.settings.find((r) => r.name === TWO_ORGANIZATIONS_REPORT_ROW)?.value).toBe(
      FOLDER_RULES_SUPPORTED,
    );
  });

  it('refuses while an older cctl is on PATH, naming the feature it predates', async () => {
    const lookup: InstallLookup = {
      ...noInstall,
      onPath: () => 'C:/npm/cctl.cmd',
      versionOf: () => '1.0.4',
    };
    expect(await formingPairBlocker(deps({ lookup }))).toBe(
      'the cctl at C:/npm/cctl.cmd (v1.0.4) predates storing one account in two organizations: ' +
        'once one is stored it cannot read the rules file, so every command it runs would fail. ' +
        'Update that install first (npm i -g @andrewtjin/cctl)',
    );
  });

  it('refuses while a live daemon reports no such row', async () => {
    const older = report([
      { name: 'daemon build', value: 'v1.0.4' },
      ...thisBuild.settings.filter((r) => r.name !== TWO_ORGANIZATIONS_REPORT_ROW),
    ]);
    expect(await formingPairBlocker(deps({ report: () => Promise.resolve(older) }))).toBe(
      'the running daemon (v1.0.4) predates storing one account in two organizations: it cannot ' +
        'read the rules file once one is stored, and would stop maintaining every slot until ' +
        'restarted on this build. Restart it first: cctl daemon restart',
    );
  });

  it('allows it with neither, and with a daemon of this build or none running', async () => {
    expect(await formingPairBlocker(deps({}))).toBeUndefined();
    expect(
      await formingPairBlocker(
        deps({
          report: () => Promise.resolve(undefined),
          heartbeat: () => Promise.resolve({ state: 'never' }),
        }),
      ),
    ).toBeUndefined();
  });
});
