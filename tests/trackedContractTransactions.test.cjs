const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { dirname, join, resolve } = require('node:path');
const { test } = require('node:test');
const {
  Account,
  Address,
  Keypair,
  Networks,
  SorobanDataBuilder,
  StrKey,
  TransactionBuilder,
  contract,
  rpc,
  scValToNative,
  xdr,
} = require('@stellar/stellar-sdk');
const ts = require('typescript');

const root = resolve(__dirname, '..');
const account = Keypair.random();
const contractAddress = StrKey.encodeContract(Buffer.alloc(32, 1));
const lockupId = '9007199254740993';

function loadSource(path, wait) {
  const cache = new Map();
  const load = (filename) => {
    if (cache.has(filename)) return cache.get(filename).exports;
    const { outputText } = ts.transpileModule(readFileSync(filename, 'utf8'), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2017,
        esModuleInterop: true,
      },
    });
    const loaded = { exports: {} };
    cache.set(filename, loaded);
    const loadDependency = (name) => {
      if (name === 'src/utils/timeout') return wait;
      if (name.startsWith('src/')) return load(join(root, name + '.ts'));
      if (name.startsWith('.')) return load(resolve(dirname(filename), name + '.ts'));
      return require(name);
    };
    new Function('module', 'exports', 'require', outputText)(
      loaded,
      loaded.exports,
      loadDependency,
    );
    return loaded.exports;
  };
  return load(join(root, path));
}

function mockBrowser(t) {
  let now = 1_800_000_000_000;
  const localStorage = Object.create({
    getItem: (key) => localStorage[key] ?? null,
    setItem: (key, value) => {
      localStorage[key] = value;
    },
    removeItem: (key) => {
      delete localStorage[key];
    },
  });
  const browser = new EventTarget();
  browser.localStorage = localStorage;
  Object.defineProperty(globalThis, 'window', { value: browser, configurable: true });
  t.after(() => delete globalThis.window);
  t.mock.method(Date, 'now', () => now);

  const loadTracker = () =>
    loadSource('src/features/trackedContractTransactions.ts', async (duration) => {
      now += duration;
    });
  return { loadTracker, localStorage };
}

function mockWallet(t) {
  t.mock.method(
    rpc.Server.prototype,
    'getAccount',
    async () => new Account(account.publicKey(), '1'),
  );
  t.mock.method(contract.Client, 'from', async () => ({
    spec: { getFunc: () => ({ inputs: [] }) },
  }));
  t.mock.method(rpc.Server.prototype, 'simulateTransaction', async () => ({
    _parsed: true,
    latestLedger: 100,
    minResourceFee: '100',
    transactionData: new SorobanDataBuilder(),
    result: { auth: [], retval: xdr.ScVal.scvVoid() },
  }));
  return {
    account: account.publicKey(),
    networkPassphrase: Networks.PUBLIC,
    contractAddress,
    fn: 'create_lockup',
    args: [],
    signTransaction: t.mock.fn(async (envelope, { network }) => {
      const transaction = TransactionBuilder.fromXDR(envelope, network);
      transaction.sign(account);
      return transaction.toXDR();
    }),
  };
}

const missing = { status: 'NOT_FOUND', oldestLedger: 90, latestLedgerCloseTime: 1_800_000_000 };
const success = { status: 'SUCCESS', returnValue: xdr.ScVal.scvU64(BigInt(lockupId)) };

test('tracks the hash before broadcast and saves the full lockup ID after a late mainnet receipt', async (t) => {
  const { loadTracker } = mockBrowser(t);
  const tracker = loadTracker();
  const write = mockWallet(t);
  const envelopes = [];
  const lookupDelays = [];
  let lastBroadcast;
  let lookupCount = 0;
  let saved = false;
  let confirmedBeforeSave;
  window.addEventListener(tracker.TRANSACTIONS_CHANGED, () => {
    const [pending] = tracker.getPendingTransactions();
    if (pending?.confirmed && !saved) confirmedBeforeSave = pending.lockupId;
  });

  t.mock.method(rpc.Server.prototype, 'sendTransaction', async (transaction) => {
    const [pending] = tracker.getPendingTransactions();
    assert.equal(pending.hash, Buffer.from(transaction.hash()).toString('hex'));
    envelopes.push(transaction.toXDR());
    lastBroadcast = Date.now();
    if (envelopes.length === 1) throw new Error('Connection dropped after broadcast');
    return { status: 'DUPLICATE' };
  });
  t.mock.method(rpc.Server.prototype, 'getTransaction', async (hash) => {
    assert.equal(hash, tracker.getPendingTransactions()[0].hash);
    lookupDelays.push(Date.now() - lastBroadcast);
    return ++lookupCount === 1 ? missing : success;
  });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (options.method !== 'POST') return new Response(null, { status: 404 });
    assert.equal(lookupCount, 2);
    assert.match(url, /\/mainnet\/lockup$/);
    assert.deepEqual(JSON.parse(options.body), { id: lockupId });
    saved = true;
    return Response.json({ status: 'success' });
  });

  const result = await tracker.submitContractTransaction(write);
  assert.equal(result.status, 'confirmed');
  assert.equal(result.lockupId, lockupId);
  assert.equal(result.synced, true);
  assert.equal(envelopes.length, 2);
  assert.equal(envelopes[0], envelopes[1]);
  assert.deepEqual(lookupDelays, [10_000, 14_000]);
  assert.equal(write.signTransaction.mock.callCount(), 1);
  assert.equal(saved, true);
  assert.equal(confirmedBeforeSave, lockupId);
  assert.deepEqual(tracker.getPendingTransactions(), []);
});

test('resumes an unresolved hash after refresh and keeps the confirmed ID through an API outage', async (t) => {
  const { loadTracker } = mockBrowser(t);
  const tracker = loadTracker();
  const write = mockWallet(t);
  const send = t.mock.method(rpc.Server.prototype, 'sendTransaction', async () => ({
    status: 'PENDING',
  }));
  let ledgerConfirmed = false;
  const receipt = t.mock.method(rpc.Server.prototype, 'getTransaction', async () =>
    ledgerConfirmed ? success : missing,
  );
  let apiAvailable = false;
  let postAttempts = 0;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    if (options.method !== 'POST') return new Response(null, { status: 404 });
    assert.deepEqual(JSON.parse(options.body), { id: lockupId });
    postAttempts += 1;
    return apiAvailable
      ? Response.json({ status: 'success' })
      : new Response(null, { status: 503 });
  });

  const pending = await tracker.submitContractTransaction(write);
  assert.equal(pending.status, 'pending');
  assert.equal(postAttempts, 0);
  assert.deepEqual(await tracker.submitContractTransaction(write), pending);
  assert.equal(send.mock.callCount(), 1);

  ledgerConfirmed = true;
  const reopened = loadTracker();
  const resolved = [];
  await reopened.resumePendingTransactions((_, result) => resolved.push(result));
  assert.equal(postAttempts, 1);
  assert.equal(resolved.length, 0);
  assert.equal(reopened.getPendingTransactions()[0].lockupId, lockupId);
  assert.equal(reopened.getPendingTransactions()[0].confirmed, true);

  apiAvailable = true;
  const lookupsBeforeSync = receipt.mock.callCount();
  await loadTracker().resumePendingTransactions((_, result) => resolved.push(result));
  assert.equal(receipt.mock.callCount(), lookupsBeforeSync);
  assert.equal(postAttempts, 2);
  assert.equal(resolved[0].synced, true);
  assert.deepEqual(reopened.getPendingTransactions(), []);
});

test('uses a verified API record when creation was saved but its response was lost', async (t) => {
  const informCreate = loadSource('src/features/informCreateLockupAPI.ts').default;
  let postAttempts = 0;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    if (options.method === 'POST') {
      postAttempts += 1;
      throw new Error('Response lost');
    }
    return Response.json({ status: 'success', result: { id: lockupId } });
  });

  await informCreate(lockupId, 'mainnet');
  await informCreate(lockupId, 'mainnet', true);
  assert.equal(postAttempts, 1);
});

test('only reports expiry when Stellar still retains the full window and has closed past it', async (t) => {
  const { readTransactionReceipt } = loadSource('src/utils/soroban/transactionReceipt.ts');
  const transaction = { hash: 'a'.repeat(64), preparedLedger: 100, expiresAt: 150 };
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 404 }));
  const check = (result) =>
    readTransactionReceipt(
      { getTransaction: async () => result },
      'https://horizon.example',
      transaction,
      true,
    );

  assert.deepEqual(await check({ ...missing, latestLedgerCloseTime: 150 }), { status: 'pending' });
  assert.deepEqual(await check({ ...missing, latestLedgerCloseTime: 151, oldestLedger: 101 }), {
    status: 'pending',
  });
  assert.deepEqual(await check({ ...missing, latestLedgerCloseTime: 151 }), { status: 'expired' });
  assert.deepEqual(await check({ status: 'FAILED' }), { status: 'failed' });
});

test('recovers the Soroban return value from Horizon when the RPC lookup fails', async (t) => {
  const { readTransactionReceipt } = loadSource('src/utils/soroban/transactionReceipt.ts');
  const transaction = { hash: 'b'.repeat(64), preparedLedger: 100, expiresAt: 150 };
  const meta = xdr.TransactionMeta.v4(
    new xdr.TransactionMetaV4({
      ext: xdr.ExtensionPoint.v0(),
      txChangesBefore: [],
      operations: [],
      txChangesAfter: [],
      sorobanMeta: new xdr.SorobanTransactionMetaV2({
        ext: xdr.SorobanTransactionMetaExt.v0(),
        returnValue: success.returnValue,
      }),
      events: [],
      diagnosticEvents: [],
    }),
  );
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({
      hash: transaction.hash,
      successful: true,
      result_meta_xdr: meta.toXdr('base64'),
    }),
  );

  const receipt = await readTransactionReceipt(
    {
      getTransaction: async () => {
        throw new Error('RPC unavailable');
      },
    },
    'https://horizon.example',
    transaction,
    true,
  );
  assert.deepEqual(receipt, { status: 'confirmed', returnValue: BigInt(lockupId) });
});

test('does not broadcast when the browser cannot save the transaction hash', async (t) => {
  const { loadTracker, localStorage } = mockBrowser(t);
  localStorage.setItem = () => {
    throw new Error('Storage disabled');
  };
  const send = t.mock.method(rpc.Server.prototype, 'sendTransaction', async () => ({
    status: 'PENDING',
  }));

  await assert.rejects(
    loadTracker().submitContractTransaction(mockWallet(t)),
    /Enable browser storage/,
  );
  assert.equal(send.mock.callCount(), 0);
});

function loadLockupDetails(t) {
  const previous = process.env.NEXT_PUBLIC_MAINNET_CONTRACT;
  process.env.NEXT_PUBLIC_MAINNET_CONTRACT = contractAddress;
  t.after(() => {
    if (previous === undefined) delete process.env.NEXT_PUBLIC_MAINNET_CONTRACT;
    else process.env.NEXT_PUBLIC_MAINNET_CONTRACT = previous;
  });
  return loadSource('src/features/getLockupDetails.ts').getLockupDetails;
}

test('loads a confirmed lockup directly from Stellar until the API indexes it', async (t) => {
  const getLockupDetails = loadLockupDetails(t);
  const address = Address.fromString(account.publicKey()).toScVal();
  const lockup = xdr.ScVal.scvMap(
    Object.entries({
      amount: xdr.ScVal.scvU64(BigInt(lockupId)),
      withdrawn: xdr.ScVal.scvU64(0n),
      start_date: xdr.ScVal.scvU64(1_700_000_000n),
      cliff_date: xdr.ScVal.scvU64(1_700_000_000n),
      end_date: xdr.ScVal.scvU64(2_000_000_000n),
      cancellable_date: xdr.ScVal.scvU64(1_700_000_000n),
      is_cancelled: xdr.ScVal.scvBool(false),
      is_vesting: xdr.ScVal.scvBool(false),
      rate: xdr.ScVal.scvU32(1),
      sender: address,
      receiver: address,
      token: Address.fromString(contractAddress).toScVal(),
    }).map(([key, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val })),
  );
  let indexed;
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.match(url, new RegExp(`/mainnet/lockup/${lockupId}$`));
    return indexed
      ? Response.json({ status: 'success', result: indexed })
      : new Response(null, { status: 404 });
  });
  const calls = t.mock.method(rpc.Server.prototype, 'simulateTransaction', async (transaction) => {
    assert.equal(transaction.networkPassphrase, Networks.PUBLIC);
    const invocation = transaction.operations[0].func.value;
    switch (invocation.functionName.toString()) {
      case 'get_lockup':
        assert.equal(scValToNative(invocation.args[0]), BigInt(lockupId));
        return { transactionData: {}, result: { retval: lockup } };
      case 'decimals':
        return { transactionData: {}, result: { retval: xdr.ScVal.scvU32(7) } };
      case 'name':
        return { transactionData: {}, result: { retval: xdr.ScVal.scvString('USD Coin') } };
      case 'symbol':
        return { transactionData: {}, result: { retval: xdr.ScVal.scvString('USDC') } };
      default:
        assert.fail('Unexpected simulation');
    }
  });

  const detail = await getLockupDetails(lockupId, 'mainnet');
  assert.equal(detail.status, 'found');
  assert.equal(detail.source, 'stellar');
  assert.equal(detail.data.id, lockupId);
  assert.equal(detail.data.amount, lockupId);
  assert.equal(detail.data.token.symbol, 'USDC');
  assert.equal(detail.data.token.decimals, 7);
  assert.equal(calls.mock.callCount(), 4);

  await getLockupDetails(lockupId, 'mainnet', detail.data.token);
  assert.equal(calls.mock.callCount(), 5);
  indexed = detail.data;
  assert.equal((await getLockupDetails(lockupId, 'mainnet')).source, 'fluxity');
  assert.equal(calls.mock.callCount(), 5);
});

test('keeps the lockup route available when the API is missing the record and Stellar is unreachable', async (t) => {
  const getLockupDetails = loadLockupDetails(t);
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 404 }));
  t.mock.method(rpc.Server.prototype, 'simulateTransaction', async () => {
    throw new Error('RPC unavailable');
  });

  assert.deepEqual(await getLockupDetails('8', 'mainnet'), { status: 'unavailable' });
});

test('reports a missing record when both the API and contract say the lockup is absent', async (t) => {
  const getLockupDetails = loadLockupDetails(t);
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 404 }));
  t.mock.method(rpc.Server.prototype, 'simulateTransaction', async () => ({
    error: 'HostError: Error(Contract, #24)\n',
  }));

  assert.deepEqual(await getLockupDetails('9', 'mainnet'), { status: 'missing' });
});
