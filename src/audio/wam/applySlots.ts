import type { AudioGraphConfig, GraphEdgeSpec, GraphNodeSpec } from '../graph/types';
import { insertBefore, insertPoint } from '../graph/channelStrips';
import type { Wam2Placement, Wam2PluginInstanceState } from './types';

const FACTORY_BY_PLACEMENT: Record<Wam2Placement, GraphNodeSpec['factory']> = {
  instrument: 'wamInstrumentSlot',
  trackInsert: 'wamTrackInsert',
  masterInsert: 'wamMasterInsert',
  sendReturn: 'wamSendReturn',
};

const ROLE_BY_PLACEMENT: Record<Wam2Placement, GraphNodeSpec['role']> = {
  instrument: 'instrumentSource',
  trackInsert: 'trackInsert',
  masterInsert: 'masterInsert',
  sendReturn: 'auxSend',
};

/**
 * Splice WAM2 slots into a declarative graph. Does not compile audio —
 * {@link compileAudioGraph} still owns connections.
 */
export function applyWamSlotsToGraph(
  base: AudioGraphConfig,
  instances: readonly Wam2PluginInstanceState[],
): AudioGraphConfig {
  const nodes = [...base.nodes];
  let edges: GraphEdgeSpec[] = [...base.edges];

  for (const instance of instances) {
    const slotId = instance.slotId;
    if (nodes.some((n) => n.id === slotId)) {
      continue;
    }
    nodes.push({
      id: slotId,
      factory: FACTORY_BY_PLACEMENT[instance.placement],
      role: ROLE_BY_PLACEMENT[instance.placement],
    });

    const attach = instance.attachToNodeId;
    if (instance.placement === 'instrument') {
      edges.push({ from: slotId, to: attach });
      continue;
    }

    if (instance.placement === 'sendReturn') {
      edges.push({ from: attach, to: slotId });
      edges.push({ from: slotId, to: 'masterSaturation' });
      continue;
    }

    const fromId = instance.interceptFromNodeId;
    if (fromId) {
      // A song names the cable it had before the mixer's strips sat on it.
      const target = insertPoint(nodes, edges, fromId, attach);
      edges = edges.filter((e) => !(e.from === fromId && e.to === target));
      edges.push({ from: fromId, to: slotId });
      edges.push({ from: slotId, to: target });
      continue;
    }

    edges = insertBefore(nodes, edges, attach, slotId);
  }

  return {
    ...base,
    id: `${base.id}+wam2`,
    name: `${base.name} + WAM2 slots`,
    nodes,
    edges,
  };
}
