// Static map of how a change to each config section reaches running clients. gateway.yaml is baked
// into the image, so nearly everything is a redeploy; only spend caps are live (admin API), the ALB
// edge is CDK, and a few Desktop/Code keys are device-resident (MDM).
import type { Propagation } from '../shared/types.js';

const redeploy = ['listen', 'oidc', 'session', 'store', 'upstreams', 'models', 'managed.policies', 'telemetry', 'access_control', 'limits', 'timeouts', 'rate_limits', 'admin', 'enforcement', 'pricing'];

export const PROPAGATION: { bySection: Record<string, Propagation>; legend: Record<Propagation, string> } = {
  bySection: {
    ...Object.fromEntries(redeploy.map((k) => [k, 'redeploy' as Propagation])),
    spend_limits: 'live',
    'alb.ingress': 'redeploy-cdk', 'alb.cert': 'redeploy-cdk', 'alb.dns': 'redeploy-cdk',
    'client.bootstrapUrl': 'mdm', 'client.forceLogin': 'mdm', 'client.parentSettingsBehavior': 'mdm',
  },
  legend: {
    live: 'Takes effect immediately via the gateway admin API',
    redeploy: 'Requires rebuilding/redeploying the gateway image (gateway.yaml is baked in)',
    'redeploy-cdk': 'Requires a CDK deploy of the gateway stack',
    mdm: 'Device-resident; delivered by MDM or a local file, not by the gateway',
  },
};
