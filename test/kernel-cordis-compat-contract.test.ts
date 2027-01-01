import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Context } from 'cordis';
import type { Fiber } from 'cordis';
import {
  cordisServiceProviderFiberName,
  getCordisFiberProvisions,
  getCordisServiceStore,
  listCordisServiceImpls,
  onCordisFiberStatus,
  releaseCordisFiberProvisions,
  wrapCordisFiberDispose,
} from '../src/kernel/host/cordis-compat.js';

/** Provide an arbitrary (non PiBotCoreServices typed) service name on any Cordis context. */
function provideRaw(ctx: Context, name: string, value: unknown): void {
  (ctx as unknown as { provide(serviceName: string, serviceValue: unknown): unknown }).provide(name, value);
}

function getRaw(ctx: Context, name: string): unknown {
  return (ctx as unknown as { get(serviceName: string): unknown }).get(name);
}

function provisionsSize(fiber: Fiber | undefined): number {
  return getCordisFiberProvisions(fiber)?.size ?? 0;
}

describe('cordis-compat contract (cordis 4.0.0-rc.16 private internals)', () => {
  it('reads the service store / fiber provisions of a real Context + Fiber and identifies provider fiber names', async () => {
    const root = new Context();
    try {
      assert.equal(typeof Context.services, 'symbol');

      const coreValue = { v: 1 };
      provideRaw(root, 'coreSvc', coreValue);
      const store = getCordisServiceStore(root);
      const allAfterCore = listCordisServiceImpls(root);
      const coreImpl = allAfterCore.find((impl) => impl.name === 'coreSvc');
      assert.ok(coreImpl, 'provided core service must be present in the private service store');
      assert.equal(coreImpl.value, coreValue);
      assert.equal(typeof coreImpl.isolate, 'symbol');
      assert.equal(store[coreImpl.isolate!], coreImpl, 'store is keyed by impl.isolate');

      // Root fiber owns the directly provided service in its private _provisions set.
      const rootProvisions = getCordisFiberProvisions(root.fiber);
      assert.ok(rootProvisions, 'root fiber must expose private _provisions');
      assert.ok(rootProvisions.has(coreImpl), 'root _provisions must contain the provided impl');
      assert.equal(cordisServiceProviderFiberName(coreImpl), 'root');
      assert.equal(cordisServiceProviderFiberName(coreImpl), root.fiber.name);

      // A plugin-like fiber that provides its own service is attributed to that fiber's name.
      let effectDisposals = 0;
      const fiber = root.use(
        {
          name: 'kernel-plugin:contract-probe',
          apply(ctx: Context) {
            provideRaw(ctx, 'pluginSvc', { v: 2 });
            ctx.effect(
              () => () => {
                effectDisposals += 1;
              },
              'contract-probe-dispose',
            );
          },
        },
        {},
      );
      await fiber.settle();
      assert.equal(fiber.snapshot.state, 'ACTIVE');
      assert.equal(fiber.name, 'kernel-plugin:contract-probe');
      assert.equal(effectDisposals, 0);

      const pluginImpl = listCordisServiceImpls(root).find((impl) => impl.name === 'pluginSvc');
      assert.ok(pluginImpl, 'service provided inside a plugin fiber must be listed');
      assert.equal(
        cordisServiceProviderFiberName(pluginImpl),
        'kernel-plugin:contract-probe',
        'provider fiber name must be readable through impl.ctx.fiber.name',
      );
      assert.equal(cordisServiceProviderFiberName(pluginImpl), fiber.name);
      assert.equal(store[pluginImpl.isolate!], pluginImpl);

      const fiberProvisions = getCordisFiberProvisions(fiber);
      assert.ok(fiberProvisions, 'plugin fiber must expose private _provisions');
      assert.ok(fiberProvisions.has(pluginImpl), 'plugin _provisions must contain its provided impl');
      assert.equal(getCordisFiberProvisions(undefined), undefined);

      await fiber.dispose();
      assert.equal(effectDisposals, 1);
      assert.equal(provisionsSize(fiber), 0, 'disposed fiber provisions are released');
      assert.equal(
        listCordisServiceImpls(root).some((impl) => impl.name === 'pluginSvc'),
        false,
        'disposed service is removed from the store',
      );
    } finally {
      await root.fiber.dispose();
    }
  });

  it('wrapCordisFiberDispose installs an own-property wrapper that runs original disposers and tears down services', async () => {
    const root = new Context();
    let effectDisposals = 0;
    try {
      const fiber = root.use(
        {
          name: 'kernel-plugin:dispose-probe',
          apply(ctx: Context) {
            provideRaw(ctx, 'disposeSvc', { v: 3 });
            ctx.effect(
              () => () => {
                effectDisposals += 1;
              },
              'dispose-probe-dispose',
            );
          },
        },
        {},
      );
      await fiber.settle();
      const provisionImpl = listCordisServiceImpls(root).find((impl) => impl.name === 'disposeSvc');
      assert.ok(provisionImpl);
      assert.ok(getCordisFiberProvisions(fiber)!.has(provisionImpl!));
      assert.notEqual(getRaw(root, 'disposeSvc'), undefined);

      let wrappedCalls = 0;
      let previousCalls = 0;
      const installed = wrapCordisFiberDispose(fiber, (previousDispose) => async () => {
        wrappedCalls += 1;
        previousCalls += 1;
        await previousDispose();
      });
      assert.equal(installed, fiber.dispose, 'wrapper must be installed as fiber.dispose');
      const descriptor = Object.getOwnPropertyDescriptor(fiber, 'dispose');
      assert.ok(descriptor && typeof descriptor.value === 'function' && descriptor.value === installed);
      assert.ok(descriptor.configurable, 'patched dispose must remain configurable');

      await fiber.dispose();
      assert.equal(wrappedCalls, 1, 'wrapper runs exactly once per dispose');
      assert.equal(previousCalls, 1);
      assert.equal(effectDisposals, 1, 'original disposer chain still runs');
      assert.equal(fiber.snapshot.state, 'DISPOSED');
      assert.equal(provisionsSize(fiber), 0, 'provisions released after dispose');
      assert.equal(
        listCordisServiceImpls(root).some((impl) => impl.name === 'disposeSvc'),
        false,
        'disposed service removed from store',
      );
      assert.equal(getRaw(root, 'disposeSvc'), undefined);
    } finally {
      await root.fiber.dispose();
    }
  });

  it('onCordisFiberStatus observes fiber status events and releaseCordisFiberProvisions drops live provisions', async () => {
    const root = new Context();
    try {
      const seen: Array<{ name: string; state: string }> = [];
      const unwatch = onCordisFiberStatus(root, (fiber) => {
        seen.push({ name: fiber.name, state: fiber.snapshot.state });
      });

      const fiber = root.use(
        {
          name: 'kernel-plugin:status-probe',
          apply(ctx: Context) {
            provideRaw(ctx, 'statusSvc', { v: 4 });
          },
        },
        {},
      );
      await fiber.settle();
      assert.equal(fiber.snapshot.state, 'ACTIVE');
      assert.ok(
        seen.some((entry) => entry.name === 'kernel-plugin:status-probe'),
        'status listener must observe the plugin fiber',
      );
      assert.ok(
        seen.some((entry) => entry.name === 'kernel-plugin:status-probe' && entry.state === 'ACTIVE'),
        `status listener must observe the ACTIVE transition (saw ${JSON.stringify(seen)})`,
      );

      // Manually release the fiber's held provisions (timed-out fiber defensive cleanup path).
      assert.equal(listCordisServiceImpls(root).some((impl) => impl.name === 'statusSvc'), true);
      assert.equal(provisionsSize(fiber), 1);
      const released = releaseCordisFiberProvisions(root, fiber);
      assert.equal(released, 1, 'releaseCordisFiberProvisions reports how many provisions it released');
      assert.equal(provisionsSize(fiber), 0, 'fiber _provisions emptied');
      assert.equal(
        listCordisServiceImpls(root).some((impl) => impl.name === 'statusSvc'),
        false,
        'released service removed from live store',
      );
      assert.equal(getRaw(root, 'statusSvc'), undefined, 'released service no longer resolvable');
      assert.equal(releaseCordisFiberProvisions(root, undefined), 0);
      assert.equal(releaseCordisFiberProvisions(root, fiber), 0, 'second release is a no-op');

      // unwatch stops further status callbacks.
      unwatch();
      const seenBefore = seen.length;
      const fiber2 = root.use({ name: 'kernel-plugin:status-after-unwatch', apply() {} }, {});
      await fiber2.settle();
      assert.equal(seen.length, seenBefore, 'unwatch must stop status callbacks');

      await fiber.dispose(); // manual release must not break later fiber disposal
      await fiber2.dispose();
    } finally {
      await root.fiber.dispose();
    }
  });
});
