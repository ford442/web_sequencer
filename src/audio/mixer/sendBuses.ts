/** The aux nodes the strips' two sends feed (#1796), and when they may not. */

import type { ReverbType } from '@/types';
import type { GraphEdgeSpec, GraphNodeId } from '../graph/types';
import type { SendBus } from './ChannelStrip';

const REVERB_NODES: Readonly<Record<ReverbType, GraphNodeId>> = {
    room: 'reverbRoom',
    plate: 'reverbPlate',
    hall: 'reverbHall',
};

/** The node a send plays into. The reverb is the one the song's reverb switch selects. */
export function sendBusNode(send: SendBus, reverbType: ReverbType): GraphNodeId {
    return send === 'delaySend' ? 'delay' : (REVERB_NODES[reverbType] ?? REVERB_NODES.plate);
}

/** Every node `from` reaches by cable. A send from one of them back into `from` would be a loop. */
export function reachableFrom(edges: readonly GraphEdgeSpec[], from: GraphNodeId): Set<GraphNodeId> {
    const seen = new Set<GraphNodeId>();
    const queue = [from];
    for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
        for (const edge of edges) {
            if (edge.from !== id || seen.has(edge.to)) continue;
            seen.add(edge.to);
            queue.push(edge.to);
        }
    }
    return seen;
}
