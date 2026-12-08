/** Message used when a live policy reload has left the provider fail-closed. */
export const POLICY_UNAVAILABLE_REASON = 'Model authorization is temporarily unavailable; requests are blocked until a valid policy is loaded.';
/**
 * Stable model-access service whose immutable decision snapshot can be replaced
 * without replacing the Cordis service object consumed by other plugins.
 */
export class ReloadableModelAccess {
    userDeclared;
    snapshot;
    policy;
    /**
     * @param policy - the policy that was validated during plugin activation.
     * @param userDeclared - the live user-declared provider lookup.
     */
    constructor(policy, userDeclared) {
        this.userDeclared = userDeclared;
        this.policy = policy;
        this.snapshot = createSnapshot(policy);
    }
    /**
     * Replace the whole decision snapshot after a validated policy reload.
     * @param policy - the newly validated policy.
     */
    replace(policy) {
        if (this.policy === policy)
            return;
        this.snapshot = createSnapshot(policy);
        this.policy = policy;
    }
    /** Enter fail-closed mode until a valid policy is published. */
    unavailable() {
        this.policy = undefined;
        this.snapshot = {
            defaultAllowed: false,
            userDeclaredAllowed: false,
            hasAuthorizedRoute: false,
            routes: new Map(),
            unavailable: true,
        };
    }
    /**
     * Decide whether a provider/model route is currently authorized. A route the
     * policy catalog lists always follows its entry, so a denial cannot be
     * overturned by a user-layer declaration; an unlisted route is authorized
     * only when the policy admits user-declared routes and the user layer
     * declares the provider; anything else falls back to `defaultAllowed`.
     * @param target - provider and model route to check.
     * @returns an allow or deny decision for the current immutable snapshot.
     */
    decide(target) {
        const snapshot = this.snapshot;
        if (snapshot.unavailable)
            return { allowed: false, reason: POLICY_UNAVAILABLE_REASON };
        const key = `${target.provider}\0${target.model}`;
        const catalog = snapshot.routes.get(key);
        if (catalog === true || (catalog === undefined && snapshot.defaultAllowed))
            return { allowed: true };
        if (catalog === undefined && snapshot.userDeclaredAllowed && this.userDeclared.has(target.provider)) {
            return { allowed: true, requiresPersonalCredential: true };
        }
        if (catalog === undefined && !snapshot.hasAuthorizedRoute) {
            return {
                allowed: false,
                reason: `No models are currently authorized for this account (requested "${target.provider}/${target.model}" is not in the authorized catalog).`,
            };
        }
        return {
            allowed: false,
            reason: `Model "${target.provider}/${target.model}" is not authorized for this account.`,
        };
    }
}
function createSnapshot(policy) {
    return {
        defaultAllowed: policy.defaultAllowed,
        userDeclaredAllowed: policy.userDeclaredAllowed,
        hasAuthorizedRoute: policy.defaultAllowed || policy.models.some(entry => entry.allowed),
        routes: new Map(policy.models.map(entry => [`${entry.provider}\0${entry.model}`, entry.allowed])),
        unavailable: false,
    };
}
