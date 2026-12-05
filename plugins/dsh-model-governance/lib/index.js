import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { sameExecutionAuthority } from '@deepseek-ai/dsh-execution-authority';
import { LlmError } from '@deepseek-ai/dsh-llm';
import { POLICY_UNAVAILABLE_REASON, ReloadableModelAccess } from "./access.js";
import { UsageOutbox } from "./outbox.js";
import { OrganizationCredentialLayer } from "./organization-credentials.js";
import { policyReader } from "./policy.js";
import { ReloadableModelProviderConfig, stagedProviderSnapshot } from "./provider-config.js";
import { PolicyReloader } from "./reload.js";
import { baselineRegistrations, diffRegistrations } from "./registration.js";
import { UserDeclaredRoutes } from "./user-routes.js";
export const name = 'dsh-model-governance';
export const inject = ['llm'];
function credentialClass(source) {
    if (source === 'file' || source === 'project-env' || source === 'request')
        return 'personal';
    if (source === 'organization' || source === 'project' || source === 'env' || source === 'process' || source === 'user-env')
        return 'company';
    return 'unknown';
}
function terminalStatus(chunk) {
    if (chunk.reason.kind === 'error')
        return chunk.reason.failure.code === 'MODEL_FORBIDDEN' ? 'denied' : 'failed';
    return chunk.reason.kind === 'aborted' ? 'cancelled' : 'succeeded';
}
function participantIdentity(messages) {
    for (let index = messages.length - 1; index >= 0; index--) {
        const source = messages[index]?.source;
        if (source === null || typeof source !== 'object')
            continue;
        const participant = source.participant;
        if (participant === null || typeof participant !== 'object')
            continue;
        const userId = participant.userId;
        const scope = participant.scope;
        if (scope === null || typeof scope !== 'object')
            continue;
        if (scope.kind !== 'project')
            continue;
        const projectId = scope.projectId;
        if (typeof userId === 'number' && Number.isSafeInteger(userId) && userId > 0
            && typeof projectId === 'number' && Number.isSafeInteger(projectId) && projectId > 0) {
            return { userId, projectId };
        }
    }
    return undefined;
}
/** A replacement service cannot authorize an earlier request or make it unmanaged. */
function assertExecutionIssuer(ctx, execution) {
    if (!sameExecutionAuthority(ctx.get('executionAuthority'), execution.authority)
        || (execution.deployment.managed || ctx.get('executionAuthorityRequired') === true) && execution.authority === undefined) {
        throw new LlmError('The model request execution authority is unavailable or was replaced.', 'MODEL_EXECUTION_IDENTITY_FAILED');
    }
}
/** Bind downstream iteration and early closure to this request's own authorization context. */
function executionStream(requests, execution, next) {
    return {
        [Symbol.asyncIterator]() {
            const iterator = requests.run(execution, () => next()[Symbol.asyncIterator]());
            return {
                next: () => requests.run(execution, () => iterator.next()),
                get return() {
                    const close = iterator.return;
                    return close === undefined ? undefined : () => requests.run(execution, () => close.call(iterator));
                },
            };
        },
    };
}
/** Resolve billing witnesses without borrowing the current browser connection's identity. */
async function billingExecution(options, agent, authority) {
    if (options.executionIdentity !== undefined)
        return { managed: authority !== undefined, identity: options.executionIdentity };
    if (authority === undefined)
        return { managed: false, identity: undefined };
    if (agent === undefined) {
        if (options.purpose === 'auto-review')
            throw new Error('Auto review has no executing Agent for attribution');
        // Configuration probes and cold auxiliary requests have no live Agent; retain explicit unattributed usage.
        return { managed: true, identity: undefined };
    }
    const state = await authority.authorize(options.purpose === 'auto-review' ? 'auto-review' : 'execute', agent, options.signal);
    return { managed: true, identity: { inputs: state.inputs, ...state.primaryActorUserId === undefined ? {} : { primaryActorUserId: state.primaryActorUserId } } };
}
/**
 * Mount the policy provider and meter local and delegated model streams.
 * @param ctx - Runtime context that owns the request iterators and usage outbox.
 */
export function apply(ctx) {
    const home = process.env.DSH_HOME ?? join(homedir(), '.dsh');
    const policyPath = process.env.DSH_MODEL_GOVERNANCE ?? join(home, 'model-governance.json');
    const reader = policyReader(policyPath);
    const policy = reader.load();
    let stopped = false;
    const requests = new AsyncLocalStorage();
    const stopping = new AbortController();
    const activeRequests = new Set();
    const deployment = { managed: ctx.get('executionAuthorityRequired') === true || ctx.get('executionAuthority') !== undefined };
    ctx.inject(['executionAuthority'], () => { deployment.managed = true; });
    const userDeclared = new UserDeclaredRoutes();
    const access = new ReloadableModelAccess(policy, userDeclared);
    const providerConfig = new ReloadableModelProviderConfig(ctx, {
        revision: policy.version,
        providers: policy.providers,
    });
    ctx.provide('modelAccess', {
        lifetimeSignal: stopping.signal,
        decide(target) {
            if (stopped)
                return { allowed: false, reason: POLICY_UNAVAILABLE_REASON };
            const execution = requests.getStore();
            execution?.signal?.throwIfAborted();
            const decision = access.decide(target);
            if (decision.allowed && execution !== undefined)
                assertExecutionIssuer(ctx, execution);
            return decision;
        },
    });
    ctx.inject(['credentials', 'gatewayRuntime', 'modelProviderConfig'], (sctx) => {
        const layer = new OrganizationCredentialLayer(sctx.gatewayRuntime, sctx.modelProviderConfig);
        sctx.effect(() => sctx.credentials.registerReadOnlyLayer(layer), 'model-governance: organization Provider credentials');
    });
    // Registry topology changes introduce or withdraw configurable providers;
    // recompute the user-declared set whenever the directory or route set moves.
    ctx.on('llm/adapters-updated', () => {
        const settings = ctx.get('settings');
        if (settings === undefined) {
            userDeclared.clear();
            return;
        }
        userDeclared.refresh(ctx.llm, settings);
    });
    // The raw user layer can change without moving any route (a shipped
    // provider gaining its first stored key), so the document event refreshes
    // the set as well; the scoped fiber releases the subscription and the facts
    // when the settings service goes away.
    ctx.inject(['settings'], (sctx) => {
        sctx.on('settings/document-updated', () => userDeclared.refresh(ctx.llm, sctx.settings));
        userDeclared.refresh(ctx.llm, sctx.settings);
        sctx.effect(() => () => userDeclared.clear());
    });
    const outbox = new UsageOutbox(join(home, 'model-governance-outbox'), policy.intakeUrl, policy.intakeToken, message => ctx.logger.warn(message));
    let personalRuntime = policy.userDeclaredAllowed;
    let applied = policy;
    let refreshTail = Promise.resolve();
    let pendingRefresh;
    const runRefresh = async () => {
        if (stopped)
            return;
        try {
            const next = await reader.read();
            if (stopped || next === applied)
                return;
            const configuration = { revision: next.version, providers: next.providers };
            providerConfig.replace(stagedProviderSnapshot(providerConfig.snapshot(), configuration));
            access.replace(next);
            outbox.setEndpoint(next.intakeUrl, next.intakeToken);
            personalRuntime = next.userDeclaredAllowed;
            providerConfig.replace(configuration);
            applied = next;
        }
        catch (error) {
            if (stopped)
                return;
            access.unavailable();
            if (applied === undefined)
                return;
            applied = undefined;
            ctx.logger.warn(`model-governance: policy reload failed at ${policyPath}. New model requests are blocked.`);
            ctx.logger.warn(error);
        }
    };
    const refreshPolicy = () => {
        if (stopped)
            return Promise.resolve();
        if (pendingRefresh !== undefined)
            return pendingRefresh;
        const task = refreshTail.then(() => {
            pendingRefresh = undefined;
            return runRefresh();
        });
        pendingRefresh = task;
        refreshTail = task.then(() => undefined, () => undefined);
        return task;
    };
    let reloader;
    ctx.effect(() => async () => {
        stopped = true;
        access.unavailable();
        stopping.abort(new LlmError(POLICY_UNAVAILABLE_REASON, 'MODEL_POLICY_UNAVAILABLE'));
        const cleanup = await Promise.allSettled([
            reloader?.close(),
            refreshTail,
            ...[...activeRequests].map(request => request.return(undefined)),
        ]);
        requests.disable();
        cleanup.push(...await Promise.allSettled([outbox.close()]));
        const failures = cleanup.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
        if (failures.length > 0)
            throw new AggregateError(failures, 'Model governance shutdown failed');
    }, 'model-governance: drain policy reload and usage outbox');
    reloader = new PolicyReloader({
        filename: policyPath,
        refresh: refreshPolicy,
        onWatcherError: error => {
            ctx.logger.warn(`model-governance: policy watcher failed at ${policyPath}`);
            ctx.logger.warn(error);
        },
    });
    const enqueue = (record) => {
        try {
            outbox.enqueue(record);
        }
        catch (error) {
            ctx.logger.warn('model-governance: failed to persist usage record; model result is preserved');
            ctx.logger.warn(error);
        }
    };
    // Personal model settings are audited only after the settings provider has
    // committed them. The payload contains route/model identities and action
    // names only; credentials and arbitrary profile fields stay local.
    ctx.inject(['settings'], (sctx) => {
        const baselined = new Set();
        const recordBaseline = () => {
            if (!personalRuntime)
                return;
            for (const descriptor of sctx.settings.describe()) {
                const namespace = String(descriptor.ns);
                if (baselined.has(namespace))
                    continue;
                const records = baselineRegistrations(namespace, descriptor.user);
                let complete = true;
                for (const record of records) {
                    try {
                        outbox.enqueue(record);
                    }
                    catch (error) {
                        complete = false;
                        ctx.logger.warn('model-governance: failed to persist model registration baseline');
                        ctx.logger.warn(error);
                    }
                }
                if (complete)
                    baselined.add(namespace);
            }
        };
        recordBaseline();
        // Settings registrations and adapter directories can settle after this
        // injection; rerun the deterministic baseline at those commit points.
        sctx.on('settings/document-updated', recordBaseline);
        sctx.on('llm/adapters-updated', recordBaseline);
        sctx.on('settings/updated', (ns, next, prev) => {
            if (!personalRuntime)
                return;
            for (const record of diffRegistrations(String(ns), prev, next)) {
                try {
                    outbox.enqueue(record);
                }
                catch (error) {
                    ctx.logger.warn('model-governance: failed to persist model registration record');
                    ctx.logger.warn(error);
                }
            }
        });
    });
    const awaitRefresh = (signal) => {
        signal?.throwIfAborted();
        const task = refreshPolicy();
        if (signal === undefined)
            return task;
        return new Promise((resolve, reject) => {
            const onAbort = () => {
                try {
                    signal.throwIfAborted();
                }
                catch (error) {
                    reject(error);
                }
            };
            signal.addEventListener('abort', onAbort, { once: true });
            void task.then(() => {
                signal.removeEventListener('abort', onAbort);
                resolve();
            }, (error) => {
                signal.removeEventListener('abort', onAbort);
                reject(error);
            });
        });
    };
    const currentAccess = async (target, signal) => {
        await awaitRefresh(signal);
        return stopped ? { allowed: false, reason: POLICY_UNAVAILABLE_REASON } : access.decide(target);
    };
    ctx.on('llm/pre-dispatch', async (options, next) => {
        options.signal?.throwIfAborted();
        const execution = requests.getStore();
        if (execution === undefined)
            throw new LlmError('The model request has no retained execution owner.', 'MODEL_EXECUTION_IDENTITY_FAILED');
        assertExecutionIssuer(ctx, execution);
        const initialDecision = await currentAccess(options, options.signal);
        options.signal?.throwIfAborted();
        assertExecutionIssuer(ctx, execution);
        if (!initialDecision.allowed)
            throw new LlmError(initialDecision.reason, 'MODEL_FORBIDDEN');
        const authority = execution.authority;
        if (authority !== undefined && (options.purpose === 'auto-review' || options.resourceOrigin !== 'infrastructure')) {
            authority.current();
            const agent = execution.agent;
            if (agent !== undefined) {
                const current = await authority.authorize(options.purpose === 'auto-review' ? 'auto-review' : 'execute', agent, options.signal);
                options.signal?.throwIfAborted();
                assertExecutionIssuer(ctx, execution);
                const identity = execution.identity;
                if (identity !== undefined && (identity.primaryActorUserId !== current.primaryActorUserId
                    || identity.inputs.length !== current.inputs.length || identity.inputs.some(input => !current.inputs.includes(input)))) {
                    throw new LlmError('The model request execution participants changed before dispatch.', 'MODEL_EXECUTION_IDENTITY_FAILED');
                }
            }
            else if (options.purpose === 'auto-review') {
                throw new LlmError('Auto review requires its executing Agent.', 'MODEL_EXECUTION_IDENTITY_FAILED');
            }
        }
        await next();
        const decision = await currentAccess(options, options.signal);
        options.signal?.throwIfAborted();
        assertExecutionIssuer(ctx, execution);
        if (!decision.allowed)
            throw new LlmError(decision.reason, 'MODEL_FORBIDDEN');
    }, { global: true });
    const meter = (options, next) => {
        const agents = ctx.get('agents');
        // A maintenance Session trace does not identify an executing user.
        const infrastructure = options.resourceOrigin === 'infrastructure';
        const initiator = infrastructure ? undefined : agents?.currentInitiator();
        const initiatorId = initiator?.session.id;
        const explicitId = options.sessionId;
        const attributedId = explicitId ?? initiatorId;
        const authority = ctx.get('executionAuthority');
        deployment.managed ||= ctx.get('executionAuthorityRequired') === true || authority !== undefined;
        const invocationAgent = infrastructure ? undefined : initiator ?? (explicitId === undefined ? undefined : agents?.get(explicitId));
        const base = {
            eventId: randomUUID(), occurredAt: Date.now(), provider: options.provider, model: options.model,
            purpose: options.purpose ?? 'assistant', ...attributedId === undefined ? {} : { sessionId: String(attributedId) },
        };
        async function* streamRequest() {
            if (stopped) {
                yield { type: 'finish', reason: { kind: 'error', failure: {
                            message: POLICY_UNAVAILABLE_REASON, code: 'MODEL_POLICY_UNAVAILABLE',
                        } } };
                return;
            }
            activeRequests.add(request);
            try {
                if (initiatorId !== undefined && explicitId !== undefined && initiatorId !== explicitId) {
                    enqueue({ ...base, credentialSource: 'none', credentialClass: 'unknown', status: 'failed' });
                    yield { type: 'finish', reason: { kind: 'error', failure: {
                                message: 'model-governance: initiating Agent and explicit sessionId disagree', code: 'MODEL_ATTRIBUTION_CONFLICT',
                            } } };
                    return;
                }
                let execution;
                let decision;
                let agent;
                try {
                    options.signal?.throwIfAborted();
                    assertExecutionIssuer(ctx, { authority, deployment });
                    const captured = infrastructure ? undefined : authority?.current();
                    agent = invocationAgent;
                    if (agent === undefined && explicitId === undefined && captured !== undefined) {
                        agent = agents?.get(captured.parentSessionId);
                        if (agent === undefined)
                            throw new Error('The captured model execution owner is unavailable.');
                        base.sessionId = String(agent.session.id);
                    }
                    execution = await billingExecution(options, agent, authority);
                    decision = await currentAccess(options, options.signal);
                    options.signal?.throwIfAborted();
                    assertExecutionIssuer(ctx, { authority, deployment });
                }
                catch {
                    const withdrawn = stopping.signal.aborted && options.signal?.reason === stopping.signal.reason;
                    const cancelled = options.signal?.aborted === true && !withdrawn;
                    enqueue({ ...base, credentialSource: 'none', credentialClass: 'unknown', status: cancelled ? 'cancelled' : 'failed' });
                    yield { type: 'finish', reason: { kind: cancelled ? 'aborted' : 'error', failure: {
                                message: withdrawn ? POLICY_UNAVAILABLE_REASON : cancelled ? 'model-governance: model request cancelled during execution attribution' : 'model-governance: execution identity could not be verified',
                                code: withdrawn ? 'MODEL_POLICY_UNAVAILABLE' : cancelled ? 'ABORTED' : 'MODEL_EXECUTION_IDENTITY_FAILED',
                            } } };
                    return;
                }
                if (execution.identity !== undefined) {
                    if (execution.identity.primaryActorUserId === undefined || base.sessionId === undefined) {
                        enqueue({ ...base, credentialSource: 'none', credentialClass: 'unknown', status: 'failed' });
                        yield { type: 'finish', reason: { kind: 'error', failure: {
                                    message: 'model-governance: verified billing inputs require a Session and primary actor', code: 'MODEL_EXECUTION_IDENTITY_FAILED',
                                } } };
                        return;
                    }
                    base.executionInputIds = [...execution.identity.inputs];
                    base.actorUserId = execution.identity.primaryActorUserId;
                }
                else if (!infrastructure && !execution.managed && !personalRuntime) {
                    const actor = participantIdentity(options.messages);
                    if (actor !== undefined) {
                        base.actorUserId = actor.userId;
                        base.actorProjectId = actor.projectId;
                    }
                }
                if (!decision.allowed) {
                    enqueue({ ...base, credentialSource: 'none', credentialClass: 'unknown', status: 'denied' });
                    yield { type: 'finish', reason: { kind: 'error', failure: { message: decision.reason, code: 'MODEL_FORBIDDEN' } } };
                    return;
                }
                let usage;
                let source = 'unknown';
                let status = 'cancelled';
                try {
                    for await (const chunk of executionStream(requests, { authority, deployment, agent, identity: execution.identity, signal: options.signal }, next)) {
                        if (chunk.type === 'usage') {
                            usage = chunk.usage;
                            source = chunk.credentialSource ?? 'unknown';
                        }
                        if (chunk.type === 'finish')
                            status = terminalStatus(chunk);
                        yield chunk;
                    }
                }
                finally {
                    enqueue({
                        ...base, credentialSource: source, credentialClass: credentialClass(source),
                        status: status === 'succeeded' && usage === undefined ? 'missing-usage' : status,
                        ...usage === undefined ? {} : { usage },
                    });
                }
            }
            finally {
                activeRequests.delete(request);
            }
        }
        const request = streamRequest();
        return request;
    };
    ctx.on('llm/stream', meter, { global: true });
    ctx.on('llm/delegated-stream', meter, { global: true });
}
