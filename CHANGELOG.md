# Changelog

## Unreleased
- **An owner node can let go of idle namespaces.** `OwnerNodeOptions.idleMs`: at a renewal, a namespace no write or
  reader (`authorityOf`) reached for that long and no session is connected to stops ordering, waits until durable and
  is released; a write, reader or session meanwhile keeps it, and the next write takes it again. Without it a node
  keeps every namespace until another claims it. `Authority.sessions()` counts the connected sessions.
  `Ownership.test.ts` ("should let go of a namespace idle for idleMs with no session, keep a used or connected one, and
  take it again on a write").
- **An `add` right: add records without changing others.** `GrantRight` has `add`: a change that makes a new item at
  or below the authority's `addAt` pattern (absent before) is allowed by an `add` grant covering the item; it changes
  nothing already there. Handlers get `ChangeContext.by` (`subject`, `actor`) of a session's or a decided request's
  writer. Test: `Grants.test.ts` ("should let an add right make new records and change none that are there").
- **Written bytes leave memory once stored.** `ByteTier.flush` drops a byte value it stored unless it was read since
  it was held; bytes read stay, oldest leaving first past `maxHotBytes`. Fix: a node that only writes bytes (an upload,
  the host's asset load) kept up to 256 MiB of them per workspace after they were stored. `Bytes.test.ts` ("should let
  written bytes leave memory once stored, and keep bytes read").
- **`WriteBehindStorage.holds(address)`** says whether a save of the namespace still waits to be written; the
  aggregate answers nodes from it. Test: `src/authority/WriteBehindStorage.test.ts`.
- **`ObjectEpochStorage`, the record of namespaces in an object store.** Each namespace is one object,
  `<workspace>/state/<address>/namespace.json` (`{ epoch, stored }`), put with `If-Match` on the ETag it read; an older
  epoch is refused (`FencedError`); a batch is written as one object first and rolled forward on load; undo history is
  kept to 100. An address with no workspace has no record. Log objects name the epoch; a writer caches at most 1,000
  namespaces; a batch is written in every folder it touches. Test: `src/authority/ObjectEpochStorage.test.ts`.
- **`WriteBehindStorage`, saves held up to a second.** Answers a save at once and writes the newest save of each
  namespace within `flushMs`, except the addresses `writeThrough` names, which are written before the save is
  answered; a fenced write is dropped and reported, a failed one retried. A removal waits out a write under way;
  `flush` retries until its deadline and throws when saves are still held. Test: `src/authority/WriteBehindStorage.test.ts`.
- **`RecordJournal`.** Writes `statenet/journal/<ms>-<node>-<n>.json` after each write to the record and reads back
  what an index missed. Test: `src/authority/RecordJournal.test.ts`.
- **`ByteObjects` is `ObjectStore`.** Breaking. It also has conditional puts (`ifMatch`, `ifNoneMatch`) and
  `PreconditionFailed`.
- **`ObjectStore`, a port for byte contents kept as objects.** Write, ranged read, copy, remove and list by key, with
  `memoryObjectStore` for tests; a byte store keeps contents there instead of in its own rows. Covered by
  statenet-pg's `src/state/bytes.test.ts`.
- **The byte tier asks each owner's limit.** `ByteTier` takes `limitOf(owner)` in place of `maxOwnerBytes`, and `limit(owner)`
  answers it, so an org the server gives more storage keeps more bytes. Breaking. Test: `src/authority/Bytes.test.ts`.
- **A sync message may be 16 MiB.** `DEFAULT_SYNC_LIMITS.maxMessageSize` went from 4 MiB to 16 MiB, so a welcome
  snapshot of an app instance with several MB of shared datasets reaches its client; past the limit the client dropped
  it and the page waited for ever. Test: `src/Validate.test.ts`.
- **An access carries a list of grants, and a write is checked by what it changes.** Breaking: `Access.grant` is
  `Access.grants`, one token per permission entry; `checkAccess` allows a right when any token allows it. The
  authority checks a change with `checkChange`: it lists the paths the change alters (`touchedPaths`, down to the
  session's deepest write or request pattern), applies it when `write` covers every one, keeps it as one request when
  some are covered only by `request`, and refuses it naming the first path neither covers. A record write then needs
  write on the fields it changes only. Covered by `src/authority/Grants.test.ts` ("touchedPaths", "record and field
  rights at the owner node").
- **Licensed under Apache-2.0 instead of MIT.** Apache-2.0 is as permissive as MIT and adds a patent grant. Releases
  before this one remain under MIT.
- **The cold tier.** `TieredByteStore` is a `ByteStore` over a warm and a cold store: puts go warm, a read finds
  bytes warm or cold and brings cold bytes back warm, and `settle(owner, idleMs)` moves bytes unread for 90 days
  (`COLD_AFTER_MS`) to cold. `isTiered` tells a store has one. Covered by `src/authority/TieredByteStore.test.ts`.
- **Fix: the bytes of a refused change are stored at once.** When server logic or a device holding the path refuses a
  client change that brought bytes, the authority flushes the owner's held bytes then, not at the next save. Covered by
  `src/authority/Bytes.test.ts` ("should store the bytes of a change server logic refuses at once…").
- **A media record is the unit of address.** Breaking. `grantPattern` refuses a pattern with a step `init`,
  `segments` or `pixels` (a grant ends at or above a record's root); a byte reference is read, and a client's
  reference checked, with read access at its record's root. A client change inside a record is rejected unless it
  sets or deletes a metadata key, repaints a block under `pixels`, or writes to a `live` record; a record inside
  another record is refused. New in `Bytes`: `RECORD_KEYS`, `RECORD_INNER_STEPS`, `isRecordRoot`,
  `recordRootAbove`, `recordOfBytePath`, `nestedRecordProblem`, `recordWriteProblem`. Covered by
  `src/authority/Bytes.test.ts` and `src/authority/Grants.test.ts` ("grants of records").
- **A client refers only to bytes its namespace refers to.** Breaking: `ByteTier.adopt` is removed, and a client's
  reference must name bytes the namespace's state, log, history or requests already refer to at a path its grants let
  it read, at the size held; a person can no longer read another's bytes of the same owner by hash, nor bytes of
  another owner. A write taking a record's segments past `MAX_RECORD_BYTES` (100 MiB) is refused, appends included,
  and bytes held for a refused write are flushed at once. Tests: `src/authority/Bytes.test.ts`.
- **Byte values: changes carry a hash, not the bytes.** A value over 1 KiB at an `init`, `segments.s<n>.bytes` or
  `pixels.r<n>.c<n>` path is a byte value (`isBytePath`, `BYTE_VALUE_MIN`, at most `MAX_BYTE_VALUE`, 2 MiB). The
  authority (option `bytes: { tier, owner }`) keeps its bytes in a `ByteTier` and records `{ "@bytes": hash, size }`
  in state, the change log, history, undo, layers and sync; client changes, server writes and device batches are
  externalized, inline text in stored state (a seed) is turned into references on load, and the tier is flushed
  before each save. Breaking: a change with a byte value at such a path is stored as a reference.
  Tests: `src/authority/Bytes.test.ts`.
- **`ByteTier` and `ByteStore` (`./authority`).** The hot tier in memory while an owner is loaded, over a warm
  `ByteStore` (put, stat, open a range, list, remove, `cleanUp`) by owner and hash; `hold`, `read`, `readAhead`,
  `sizeOf`, `forget`, a quota of 1 GiB per owner
  (`MAX_OWNER_BYTES`), `BYTES_GRACE_MS` (24 h). Tests: `src/authority/Bytes.test.ts`.
- **Window reads and the `bytes` message.** `read` (code 15) asks for a window of an ordered map, a start key and a
  count; the answer carries its entries and later appends arrive while the client stays subscribed. `bytes` (code 16)
  asks for and carries the bytes of references. The client resolves `init` and block references itself and
  segments through `openWindow` / `closeWindow`. Tests: `src/authority/Bytes.test.ts`, `src/Wire.test.ts`.
- **Fix: a standalone client saves its changes at once.** The once-a-second hold on the confirmed state applied
  without an authority too, where the confirmed state is the user's own changes: a reload within the second lost them.
  A standalone client now saves it at once. Tests: `src/Client.local.test.ts` ("should save each local change at once"),
  `src/LocalStore.browser.test.ts` ("should report a quota error and keep the state in memory").
- **Fix: the confirmed state saves at most once a second.** Every change from the authority saved the whole confirmed
  state to IndexedDB (a copy through the store proxy, two `JSON.stringify` calls and a put), which took about 80% of
  the main thread of an app with a walking 3D model and held it at 125 ms a frame. `SyncClientOptions.confirmedSaveEveryMs`
  (1000 by default) holds it: the first change after a quiet spell saves at once, later ones in one save at the end of
  the wait, and `stop` saves what waits; the outbox and local changes still save at once
  (docs/design/stateui-3d-fur-and-speed.md). Tests: `src/Client.local.test.ts` ("should save the confirmed state once
  at once and once at the end of the wait for many changes from the authority", "should save a confirmed state that
  waits on stop").
- **Fix: a write token's scope is read once.** `heldPatterns` read the token's whole scope for each namespace, so
  taking a token over a seed of 2523 namespaces blocked for about three seconds; it now keeps each scope's reading.
  Covered by the write token tests.
- **An owner node renews all its leases in one call.** `OwnershipStore.renew(node, leases, leaseMs)` takes every
  `Lease` (`{ address, epoch }`) a node hosts and gives the addresses it still owns; `OwnerNode` keeps one timer for
  them (every third of the lease), skips a tick while a renewal runs, and releases a namespace left out of the answer.
  A timer and a store write per namespace saturated Postgres with a few thousand namespaces. Breaking:
  `renew(address, node, epoch, leaseMs): Promise<boolean>` is gone. Test: `Ownership.test.ts` "should renew every
  hosted lease in one call per interval, and release a namespace the store no longer gives it".
- **Ephemeral values are never stored on the device** (docs/design/instance-layers-and-history.md). `SyncClientOptions.ephemeral`
  (and `setPaths({ ephemeral })`) names paths whose changes are sent while online and dropped while offline, never kept
  in the saved outbox; the saved confirmed state leaves them out, and every path the authority marked ephemeral too.
  A state saved without values it had is saved at revision 0, so the next start gets a snapshot. Unsent ephemeral
  changes fold and go at most `ephemeralEveryMs` apart (33 ms by default); the newest always goes. Test:
  `src/Client.meta.test.ts`.
- **A relay keeps only the newest value of an ephemeral path.** An older entry of its log at the path takes the newest
  value, so a listener caught up from the log replays every revision and no older value stays in memory. Test:
  `src/authority/Relay.test.ts`.
- **`noHistory` keeps paths out of undo, and stored history is trimmed on load.** `AuthorityOptions.noHistory` lists
  paths whose changes are applied, pushed and saved but never undone, and do not clear the undone changes; stored
  history is filtered by it (and by the ephemeral and secret paths) and cut to `history` when the authority starts.
  `OwnerNodeOptions.history` gives a plain host's authorities a history by address, with a catch-up log as long. Tests:
  `src/authority/History.test.ts`, `src/authority/Ownership.test.ts`.
- **Fix: a dotted name keeps its dots in a plain host's namespace.** The plain host of an `OwnerNode` without one of its
  own names an address's authority by turning `/` into `.` and keeps the dots of a step (`4/model/common.party.person`
  is `4.model.common.party.person`, as clients say hello), where it turned them into `_` before. Test: `src/authority/Ownership.test.ts`.
- **Each accepted change names its actor** (docs/design/statenet-write-token.md, Decisions 2026-12-01).
  `RevisedChange.actor` is a person or agent id the authority sets: from the session's access (`actorOf`: `Access.agent`
  when an agent acts for the subject, else the subject), a server write's `actor` (`ServerWrite.actor`), the
  requester of an approved request (`StoredRequest.actor`), the session that sent `undo` or `redo`
  (`undo(actor?)`, `redo(actor?)`), and for a device's changes the actor its node put on them (`ActedChange` for
  `fold` and `checkFold`; `accept` takes it from each change). A client cannot set it: a client change has no place
  for it, and `submit` and `order` refuse a change carrying one as `invalid`. `Relay` and `Cut` projections keep it.
  The wire carries it on a revised change (op plus 8, the actor after `base`), still protocol 4; `Validate` admits it on
  revised changes only. `WriteTokenClaims.agent` names an agent that took a token. Tests: `src/authority/Actor.test.ts`,
  `src/Wire.test.ts`.
- **`HeldToken.discard` gives a token back without what it ordered** (docs/design/statenet-seed.md, stage 2).
  The changes ordered in the same task and not yet sent are dropped before the token is returned, so a batch that
  throws part way lands nothing. Covered by `src/Holding.test.ts`.
- **A node may take an ownership record already in its own name** (docs/design/statenet-seed.md, stage 1). The
  memory `OwnershipStore`'s `take` succeeds when the record names the taking node, under a new epoch, so a node
  that asked for a namespace and was handed it is not refused by its own record. Covered by Magnetic's
  `src/statenet/LocalClaims.test.ts`.
- **The device's store in IndexedDB** (docs/design/state-definitions-and-instances.md, offline).
  `openIndexedDbLocalStore(namespaces, options)` opens a `LocalStore` over IndexedDB: it reads the given namespaces'
  parts when it opens, serves reads from memory and writes through in order; a refused write is reported and goes to
  `onError`. Fix: the README and this changelog had their own beginning pasted in where a `` `$` `` was meant.
  Tests: `src/IndexedDbLocalStore.browser.test.ts`.
- **Undo and redo of a namespace history** (docs/design/state-definitions-and-instances.md, instances).
  `AuthorityOptions.history` keeps that many client changes with what their paths held before; the new client
  messages `undo` and `redo` (wire codes 13 and 14), `SyncClient.undo()`/`redo()` and `Authority.undo()`/`redo()`/
  `history()` step it back and forward as server writes, so no server logic runs. A new change clears what was
  undone; ephemeral and secret changes are never kept; the history is saved with the namespace. With `access`, only a
  session that may write `$` may undo. Tests: `src/authority/History.test.ts`, `src/Client.meta.test.ts`,
  `src/Wire.test.ts`.
- **Local and secret paths** (docs/design/state-definitions-and-instances.md, metadata). `SyncClientOptions.local`
  (a node's `@local`): a change at or below one is never sent; it is kept in the local store's new `local` part and
  laid over the confirmed state and outbox, so it survives a reload on that device. `SyncClientOptions.secret` and
  `AuthorityOptions.secret` (a node's `@secret`): the client sends such a change only while online, drops it while
  offline and never writes it to the local store or the confirmed state; the authority runs access and server logic
  on it, hands it to the `onApplied` handlers, and never applies, logs, pushes, saves or keeps it as a request.
  `SyncClient.setPaths` replaces both lists for a host that learns them from a document. Breaking: the ack result
  `passed` (wire index 4) answers a secret change, and `WriteOutcome` gains it. Tests: `src/Client.meta.test.ts`,
  `src/authority/Secret.test.ts`.
- **`encodeCbor` leaves out undefined members when asked, and writes as deep as it is told** (docs/design/
  statenet-wire-format.md, W3). `CborEncodeOptions` adds `omitUndefined` and `maxDepth`; statenet's mesh protocol 5
  uses both. Fix: the sync wire writes to the depth it reads (`maxDepth` + 4), so a change whose value is at the
  sync depth limit no longer throws when sent. Tests: `src/Cbor.test.ts` ("should leave out a member that is undefined
  only when asked to…"), `src/Wire.test.ts` ("should write and read a change whose value is as deep as the limits
  allow").
- **Sync protocol 4: binary after hello** (docs/design/statenet-wire-format.md, W2). Breaking: `PROTOCOL_VERSION` is 4
  and `PROTOCOL_VERSIONS` `[4]`; a hello of 1 to 3 is `invalid-message`. `createSyncWire(limits?)` (`src/Wire.ts`) is
  one connection's side: `hello` and `error` stay JSON text, every other message is a CBOR array `[code, …fields]`
  with no field names, ops, results, statuses and codes as indexes into their closed lists, paths numbered per side of
  the connection the first time they go (`[n, path]`, then `n`; text past `MAX_WIRE_PATHS`, 4,096), and uuid ids as 16
  bytes. A decoded message passes the same checks as a parsed one (`validateMessage`, new). Breaking: `SyncTransport`,
  `TransportConnection`, `AuthorityConnection` and `AuthoritySession` carry `string | Uint8Array`; the client and each
  authority session read and write through a wire. Breaking: every session gets `durable`, `requests` and ephemeral
  changes, as protocol 3 did; `Authority.submit` lost `protocol`, and the welcome report no longer names one.
  `wireTypeOf(data)` names a binary message's type from its first two bytes, for relays. On the session of
  `node scripts/wire-size.ts` (best of 7 runs on the tower): welcome JSON 105,717 bytes, protocol 4 88,893 (84%); the
  1,000 changes messages 209,532 against 88,831 (42%); writing all of them 1.0 ms as JSON text and 3.1 ms through a wire,
  reading 1.1 ms with `JSON.parse` alone against 5.8 ms through a wire with every message checked. Tests:
  `src/Wire.test.ts` (every message type both ways, path numbers and the table's end, uuid bytes, the welcome's order,
  text and binary refusals, a protocol 3 hello refused as `invalid-message`, `wireTypeOf`), and the authority, client
  and request tests over the wire (`src/__fixtures__/Wired.ts`).
- **A CBOR codec for the binary wire** (docs/design/statenet-wire-format.md, W1). `encodeCbor` and `decodeCbor`
  (`src/Cbor.ts`, no dependency, browser-safe) carry JSON's values in a subset of CBOR, and byte strings with
  `{ bytes: true }`; decoding refuses anything JSON could not carry and input past `CborLimits` (`DEFAULT_CBOR_LIMITS`)
  before allocating for it, with a `CborError` of code `too-large`, `too-deep`, `malformed` or `unsupported`. Nothing
  sends it yet: sync protocol 4 (W2) does. A session of a welcome of 300 orders and 1,000 one-change `changes` messages (`node scripts/wire-size.ts`, best of 7 runs on the tower): JSON 105,717 and 209,532 bytes, CBOR 88,939 and 173,158 (84% and 83%); encoding 1.0 ms as JSON text (UTF-8 bytes included) and 2.3 ms as CBOR, decoding 1.1 ms and 3.4 ms. Most of the saving is meant to come from W2's arrays, path
  numbers and byte ids. Tests: `src/Cbor.test.ts` (the RFC 8949 examples, refusals, limits, and 2,000 generated values
  decoded as `JSON.parse(JSON.stringify(value))` would).
- **A session can follow requests only: `hello.requests`** (docs/design/statenet-requests.md, follow-ups). A protocol 3 `hello` with `requests: true` is welcomed with its requests and no state (`changes: []`) and then gets `requested` and `decided` but no `changes` or `durable`; `requests` with another protocol is `invalid-message`. A relay that serves state from its cache opens one to the owner for a browser's requests. Test: `src/authority/Requests.test.ts` ("should welcome a session that asked for requests only with its requests, and send it no changes or watermark").
- **An owner node's plain host names an authority by its address with `/` as `.`** (`alice.notes.user`), as every client of the address says hello, so a session tunnelled to it is not refused as `wrong-namespace`. Storage is by address, so nothing stored moves. Tests: statenet `src/mesh/groups.test.ts`, `ownerMesh.test.ts`, `clientServer.test.ts`.
- **A request lives as long as its grant's entry says, not its token** (docs/design/statenet-requests.md, R3c). `GrantClaims` gains `requestMs` (a request's life, at most `MAX_REQUEST_MS`, 30 days) and `lasts` (when the entry ends; the token's expiry when absent). `verifyGrant` and `checkAccess` give the smallest of each over the chain (`AccessAllowed.lasts`, `requestMs`; the owner's `lasts` is infinite), a token is refused once `lasts` passes, and the authority ends a request at `min(at + (requestMs ?? lifeMs), lasts)`. Before, a request made with a short-lived token ended with the token. Test: `src/authority/Requests.test.ts` ("should keep a request past its token's expiry for the grant's requestMs, within the entry's lasts").
- **Requests that wait for the owner** (docs/design/statenet-requests.md, R1). Breaking: sync protocol 3 (`PROTOCOL_VERSION`; an authority speaks 1 to 3). With `AuthorityOptions.access`, a change from a protocol 3 session that may `request` its path and not `write` it is kept as a pending request (`StoredRequest`, its id the change's) and acked `requested`; the requester and everyone who may decide it (the owner, or someone who may read and write the path) get `requested { request }` (`SyncRequest`) and, when it ends, `decided { id, status, decidedAt, code?, note? }`; `welcome.requests` lists them again. `approve`, `reject` (with a note) and `withdraw` decide one; one not made is an `error` (`REQUEST_ERROR_CODES`). Approval runs the owner's change handlers with `stale` from the request's base and `ChangeContext.request`; a refusal ends it `rejected` with `logic`. `AuthorityOptions.requests` (`RequestOptions`): 7 days to live, never past the grant, decided ones kept 30 days, 50 per requester and 1000 per namespace (`unsaved` past them), checked every minute, at each hello and decision; a revoked entry ends a request `revoked`. A protocol 1 or 2 session gets `access` as before. `GrantRight` gains `request`. `Authority.submit` answers a change at once, and `OwnerNode` orders through it with the writer's access: `write(address, change, via, access)`, `NodePeer.write` takes `access`, a handoff's `queued` writes keep it (`QueuedWrite`), `OwnerNodeOptions.access` has plain authorities check it, and `WriteOutcome` gains `requested`. The sync client drops a requested change from its outbox and keeps its requests: `onRequests`, `requests()`, `approve`, `reject`, `withdraw`. Tests: `src/authority/Requests.test.ts`, statenet's `src/mesh/groups.test.ts` ("requests across groups").
- **An `EpochStorage` writes nothing for a save that landed already under its epoch** (docs/design/statenet-network.md, S8). One owner's save of a serial is always the same, so such a save is one sent again: after an aggregate restarted, or over another relay. It is answered as saved, writes nothing and never takes the state back. `StoredNamespace.serial` counts every change to what is saved, a `$.server` write and a request too, which take no revision; `isResave` compares the revision, then the serial (`serialOf`: the revision when there is none). `createMemoryEpochStorage` keeps the rule; the interface says it. Tests: `src/authority/Requests.test.ts` ("should write a save that takes no revision under the same epoch, and skip one sent again"), statenet's `src/mesh/aggregate.test.ts`.
- **Grants name an owner and a pattern; relays cut what a reader gets** (docs/design/statenet-permissions.md, S14a). Breaking: `GrantClaims` has `entry` (the permission entry it was made from), `owner` and `pattern` in place of `id`, `address` and `prefix`; a passed-on grant must have the same owner and a pattern its parent's contains. `addressPath` places a namespace's path in its owner's tree, `patternReach` and `grantPattern` read a pattern, and `checkAccess` answers `cut` for a read above the pattern's matches, which a relay applies to that listener's snapshot and changes (`cutTo`, `src/authority/Cut.ts`). Breaking: revocations name the entry (`Relay.revoke(entry, expires)`, `RelayListener.revoked(entry, expires)`). `addressCovers`, `isWithinPrefix` and `grantAllows` are gone; `isWithinPattern` and `touchesPattern` are gone, and the authority's handlers and ephemeral paths use `@punyts/state`'s matcher. Tests: `src/authority/Grants.test.ts` ("should give a reader whose grant reaches below its prefix only what the pattern matches, and refuse such a write", "should place a namespace's path in its owner's tree, and say how far a pattern reaches there").
- **A rejected ack says what kind of refusal it is.** `AckMessage.code` is one of `REJECTION_CODES` (`unsaved`, `access`, `invalid`, `logic`, `unavailable`; `RejectionCode`, `isRejectionCode`), so a client can tell a person why without showing the reason, which server logic may fill with values. The authority sends `unsaved` past `maxUnsaved`, `access` for a grant that does not cover the path, `logic` for a server logic refusal and `invalid` for a server-only path or a missing parent; `WriteOutcome` carries the code of a forwarded write, and an owner node that stopped, moved or closed answers `unavailable`. `parseMessage` refuses a code outside the list. `SyncRejection.code` passes it to `onRejected`. Tests: `src/Validate.test.ts` ("should take a rejection code from the closed list, and refuse another"), `Authority.test.ts`, `Grants.test.ts`, `Ownership.test.ts`, `ServerLogic.test.ts`.
- **A limit of unsaved changes.** `AuthorityOptions.maxUnsaved` (10000 by default) bounds the changes an authority holds while its saves do not land, as a node's do while its link to the aggregate is down. Past it a client change is acked `rejected` and `write` and `writeAll` throw (a batch whole), until a save lands; ephemeral changes still pass. A refusal tries a failed save again, since a refused change starts no save. The authority reports when it starts and stops refusing, with the count. Tests: `Authority.test.ts` (the limit of unsaved changes).
- **Reporting by area, never a value.** Breaking: the `state-sync` category is replaced by `state-sync.client` (start, connect, hello, welcome with snapshot or change count, changes queued, sent and applied by path and revision, acks, revision gaps, reconnects with their delay, revoke, stop), `state-sync.capture` (each captured batch by op and path, with the writes folded), `state-sync.authority` (load and save with their duration in ms, connects and leaves, welcomes, each change applied, adjusted or rejected with the kind of refusal, server writes, close), `state-sync.relay` (upstream subscriptions, welcomes, gaps, epochs, listeners joining, leases and grants ending, changes passed on) and `state-sync.ownership` (taking, claiming, handing off, losing and releasing a namespace, forwarded writes). Per-change reports are guarded with `isReported`. Fix: failures report an error's name, not its message (a storage or handler error may hold values), a client's error by its code only, and a handler's rejection by its kind, not its reason. Tests: `src/Reporting.test.ts`.
- **`FencedError` says what it refused.** It carries `address`, `epoch` (of the refused save) and `current` (the newest epoch the namespace was saved under), so statenet's aggregate can send a fence across the mesh and the node can throw it again.
- **Owner nodes with a host of their own.** `OwnerNode` takes a `host` (`NamespaceHost`): an app server gives its own authorities (with its logic and storage, fencing its saves by the epoch it is given), and may restart them between writes; plain authorities over `storage` stay the default. `place(address)` says where a namespace is ordered (here, taking it when nobody holds it, or at its owner), `owns` whether it is here; `authorityOf` and `stop` are now async. The nodes an owner reaches are `NodePeer`s (`write`, `claim`, `handoff`), so a peer can be another process over the mesh. `Authority.onClose`; `createAuthorityUpstream` never serves `$.server` and closes its listeners when the authority closes. Tests: `Ownership.test.ts`, `Relay.test.ts`.
- **Fix: a relay caches a whole namespace.** A subscription to `$` cached nothing, so its snapshots were empty; a change of the whole namespace now replaces the cache. Test: `Relay.test.ts`.
- **Owner nodes and moving ownership.** `OwnerNode` holds the authority of each namespace it owns and passes other writes to the owner; `claim` and `handoff` move a namespace without two writers (the owner stops ordering, waits until it is durable, and hands over its revision, epoch and the writes that came meanwhile), and a namespace whose owner's lease ran out is taken over on the next write. `OwnershipStore` (compare-and-swap on the epoch) and `EpochStorage` (a save from an older epoch is refused with `FencedError`) are ports, with memory versions. `ClaimPolicy` moves ownership only to a node that sends most of the writes, with a cooldown. Relays refuse batches from an older epoch and start over from a snapshot under a newer one. Tests: `Ownership.test.ts`.
- **Grants.** `signGrant`, `verifyGrant` and `checkAccess`: Ed25519-signed read and write grants for an address and a path prefix, a root signed by the owner of the address and grants passed on, each no wider than the one before (`addressCovers`, `isWithinPrefix`), retired keys verifying only what they signed before, and a `RevocationList`. A relay with `grants` checks every subscription's read on subscribe and each renewal, `revoke` closes the listeners whose read rests on a grant and passes the revocation down; `node` and `trustedNodes` let relays trust the relays below them. An authority with `access` checks every client change against its connection's grant (`connect(connection, access)`). Tests: `Grants.test.ts`.
- **Relays.** `createRelay(upstream, options)` serves subscriptions to an address and path prefix: one upstream subscription per address and prefix however many listeners ask, a cache of the prefix with its recent changes, catch-up from the cache (the changes since a listener's revision, or a snapshot), leases (`renew`, `sweep`, `leaseMs`), and a new upstream subscription from its own revision when a batch skips one. `createAuthorityUpstream(resolve)` serves an owner's authorities, projecting each change onto the prefix (`projectChange`). `Authority` has `onChanges` (every committed change) and `changesSince`. Tests: `Relay.test.ts`.
- **Protocol 2: the durable watermark and ephemeral paths.** A client sends `protocol: 2`; an authority speaks 1 and 2. After each save lands the authority sends protocol 2 clients `durable { revision }` (and puts `durable` in `welcome`): every change up to it is stored. `Authority` has `durable()`, `whenDurable(revision?)` and `onDurable`. `AuthorityOptions.ephemeral` lists paths (`*` for one segment) whose changes are applied and pushed marked `ephemeral: true` (to protocol 2 clients) but never saved, never logged in storage and never hold up the watermark. The client reports `pending` (its changes applied but not durable yet, counted only once the authority sends a watermark), has `durable()`, and calls `onDurable(revision, committedIds)`. Tests: `Authority.test.ts` (durability, a client of an authority with a watermark).
- **Works on a page served over plain HTTP on a network address.** `crypto.randomUUID` exists only in a secure context (HTTPS or localhost), so the sync client and capture threw there. Their default ids now come from `randomId()` (exported), which falls back to a version 4 UUID from `crypto.getRandomValues`.
- **Revoked access.** The error code `revoked` (`REVOKED_CODE`) tells a client it may no longer have the namespace. The sync client then stops for good (no reconnect, no save, `start` does nothing), deletes every part of the namespace from its local store (the confirmed state, the outbox and the host's document) and calls `onRevoked(message)`. A client that was offline is told on its next `hello`. `forgetNamespace(store, namespace)` and `LOCAL_PARTS` are exported. For Magnetic's revocable share links.

## 0.8.0
- **Server logic after a change, batched writes and reads.** `authority.onApplied(handler)` runs server logic after a client change is committed and acknowledged, with the change as applied and the client id. `authority.writeAll(writes)` applies server writes in order and pushes those outside `$.server` in one `changes` message, checking every path first. `authority.get(path)` returns a copy of one value. `captureChanges` takes `origins`, write origins captured besides untagged writes (the writes of local logic).
- Docs: the README describes the three modes (Standalone, Persisted, Full) and has security notes (AMM-1822).

## 0.7.0
- **Sparse states.** `applyChange` creates missing parents as empty objects for a set, replace or merge (a merge with nothing to merge into sets), and a delete below a missing parent does nothing. `createAuthority({ createParents: true })` accepts client changes and server writes below a missing parent instead of rejecting them, for states that hold only what a user changed, such as the articulation of `$.app` (AMM-1819).

## 0.6.0
- **`$.server` encryption at rest.** `createAuthority({ serverKey })` saves each direct child of `$.server` encrypted with AES-256-GCM, a fresh nonce and the namespace and name as additional data, and decrypts it on load; a wrong key or tampered data fails with a clear error. Without a key the authority keeps no `$.server`: a server write there throws and a state holding one is refused. `encryptServerBranch` and `decryptServerBranch` are exported. The authority now needs Node (`node:crypto`) (AMM-1816).

## 0.5.0
- **Server logic.** `authority.onChange(pattern, handler)` registers change handlers for wildcard paths that apply, adjust or reject a client change, with the stale flag and the changes since its base; `adjusted` acks carry the value. `authority.write` makes server writes at the next revision, pushed to every client; writes under `$.server` are kept and saved without a revision and never leave the authority. `authority.onEmit` hands client emits to the app server, and `authority.emit` sends one to every client (AMM-1815).

## 0.4.0
- **Authority.** `@punyts/state-sync/authority`: `createAuthority` owns a namespace's order of changes. It answers `hello` with the logged changes or a snapshot, applies each change at the next revision in arrival order, acks it, pushes it to the other connections, applies a repeated change id once, rejects changes under `$.server` or a missing parent, and saves the state, revision, log and applied ids through the `NamespaceStorage` port (`createMemoryNamespaceStorage` for tests). Connections come in through `authority.connect({ send, close })` (AMM-1814).

## 0.3.0
- **Local store and Standalone mode.** The `LocalStore` port with `createWebLocalStore` (over `localStorage`) and `createMemoryLocalStore`. With `localStore` the sync client mounts the saved confirmed state, revision and outbox on start and saves them as they change, coalesced to a microtask; a failed save (a quota error) is reported and sets `saveFailed` in the status while the client keeps running in memory. A client with no `transport` is `standalone`: changes are confirmed at once and kept in the local store. Chromium tests (`npm run test:browser`); the library moves to Vitest 4 (AMM-1813).

## 0.2.0
- **Sync client.** `createSyncClient` keeps the confirmed state and revision and an ordered outbox, shows the confirmed state with the outbox on top through a `StoreBridge`, folds waiting changes, sends `hello` and the outbox on `welcome`, handles `applied`, `adjusted` and `rejected` acks (`onRejected`), catches up again on a revision gap, and reconnects with backoff through a `SyncTransport`, reporting `connecting`, `online` or `offline` and the changes waiting (`onStatus`). `createStoreBridge` is the bridge to a store in the same page, and `applyChange` applies a change with the store's own methods (AMM-1812).

## 0.1.0
- **Changes, messages and capture.** The change and revised change, the sync protocol messages (`hello`, `welcome`, `changes`, `change`, `ack`, `emit`, `error`) with `parseMessage`, which refuses unknown types and keys, wrong shapes, paths that are not sync paths, values that are not JSON and messages past the `SyncLimits`; `isSyncPath`; `captureChanges`, which turns a store's own writes into changes batched to a microtask and folded; and `syncSnapshot` (AMM-1811).
