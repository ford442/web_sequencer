import React, { Suspense, useLayoutEffect, useReducer } from 'react';
import { ContactShadows, Float, PerformanceMonitor, Stars } from '@react-three/drei';
import { useThree } from '@react-three/fiber';
import { CameraRig } from './studio3d/CameraRig';
import { Panel } from './studio3d/Panel';
import { StudioCanvas } from './studio3d/StudioCanvas';
import { StudioEnvironment } from './studio3d/StudioEnvironment';
import { useContextRecovery } from './studio3d/useContextRecovery';
import { useStudioQuality } from './studio3d/useStudioQuality';
import { useAppContexts } from '../contexts/useAppContexts';
import { PanelErrorBoundary } from './errors/PanelErrorBoundary';
import { PanelFallback } from './errors/PanelFallback';

interface Studio3DProps {
  header: React.ReactNode;
  sequencer: React.ReactNode;
  keyboard: React.ReactNode;
  rack: React.ReactNode;
}

const FLOOR_Y = -10;

/**
 * The soft shadows are drawn once and kept, and rendering <ContactShadows> again
 * draws them again. Memoised, so that the studio standing back or resuming does
 * not: only another `version` (a panel changed size) or resolution does.
 */
const FloorShadows = React.memo(({ resolution, version }: { resolution: number; version: number }) => {
  const invalidate = useThree((state) => state.invalidate);
  // On demand, nothing else may ask for the frame that draws them.
  useLayoutEffect(() => invalidate(), [invalidate, resolution, version]);
  return <ContactShadows position={[0, FLOOR_Y + 0.01, 0]} opacity={0.6} scale={40} blur={2} far={4} resolution={resolution} frames={1} />;
});

// ⚡ Bolt: Added React.memo to prevent unnecessary re-renders when parent state changes.
export const Studio3D: React.FC<Studio3DProps> = React.memo(({ header, sequencer, keyboard, rack }) => {
  // The panels are React roots of their own: carry the app's contexts into them.
  const contexts = useAppContexts();
  const { profile, context, dpr, reducedMotion, frameloop, adaptive, onFast, onSlow } = useStudioQuality();
  const [shadowVersion, refreshContactShadows] = useReducer((n: number) => n + 1, 0);
  const { status, generation, recovery } = useContextRecovery();

  return (
    <div className="relative w-full h-screen bg-black">
      {/* isolate: drei stacks the canvas and panels at z-indexes in the millions,
          which would otherwise sit above the exit button and every overlay. */}
      <div className="isolate w-full h-full">
        <PanelErrorBoundary panel="3d-scene">
          {/* A lost canvas stays mounted: only it can hear that its context is back. */}
          {status !== 'failed' && <StudioCanvas key={`${context.powerPreference} ${context.antialias} ${generation}`} context={context} dpr={dpr} frameloop={frameloop} shadows={profile.shadows} events={recovery}>
            {adaptive && <PerformanceMonitor onIncline={onFast} onDecline={onSlow} />}
            <color attach="background" args={['#050709']} />
            <fog attach="fog" args={['#050709', 25, 60]} />

            {/* Cinematic Lighting */}
            <StudioEnvironment />
            <ambientLight intensity={0.2} />
            <pointLight position={[10, 10, 10]} intensity={150} color="#06b6d4" />
            <pointLight position={[-10, 5, -10]} intensity={150} color="#a855f7" />
            <spotLight
              position={[-8, 16, 10]}
              angle={0.7}
              penumbra={1}
              intensity={9000}
              castShadow={profile.shadows}
              shadow-mapSize={[2048, 2048]}
              shadow-radius={5}
              shadow-bias={-0.0005}
            />

            {/* Environment */}
            <Stars radius={100} depth={50} count={profile.stars} factor={4} saturation={0} fade speed={reducedMotion ? 0 : 1} />

            {/* Custom First Person Camera - OrbitControls REMOVED */}
            <CameraRig parallax={!reducedMotion} still={frameloop === 'demand'} />

            <Suspense fallback={null}>
              <group position={[0, -0.5, 0]}>
            
                {/* Header - Floating Top HUD */}
                <Float enabled={!reducedMotion} speed={2} rotationIntensity={0.1} floatIntensity={0.2}>
                  <Panel name="header" contexts={contexts} position={[0, 3.5, -1]} rotation={[0.1, 0, 0]} scale={0.25} onResize={refreshContactShadows}>
                    {header}
                  </Panel>
                </Float>

                {/* Sequencer - Main Desk */}
                <Panel name="sequencer" contexts={contexts} position={[0, 0, 0]} rotation={[-0.2, 0, 0]} scale={0.3} onResize={refreshContactShadows}>
                  {/* The grid fits its box, and a panel has no height of its own to give it:
                      unbounded it grows until it covers the header. */}
                  <div className="h-[480px]">{sequencer}</div>
                </Panel>

                {/* Keyboard - Lower Desk */}
                <Panel name="keyboard" contexts={contexts} position={[0, -3.5, 1.5]} rotation={[-0.4, 0, 0]} scale={0.3} onResize={refreshContactShadows}>
                  {keyboard}
                </Panel>

                {/* Hardware Rack - Bottom/Front */}
                <Panel name="rack" contexts={contexts} position={[0, -6.5, 3]} rotation={[-0.6, 0, 0]} scale={0.3} onResize={refreshContactShadows}>
                  {rack}
                </Panel>

              </group>

              {/* Floor Reflection */}
              <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, FLOOR_Y, 0]} receiveShadow>
                <circleGeometry args={[60, 48]} />
                <meshStandardMaterial color="#39424d" roughness={0.2} metalness={0.6} />
              </mesh>
              <FloorShadows resolution={profile.contactShadowSize} version={shadowVersion} />
            </Suspense>
          </StudioCanvas>}
        </PanelErrorBoundary>
      </div>

      {status !== 'ok' && (
        <div className="absolute inset-0 flex items-center justify-center bg-black">
          <PanelFallback
            panel="3d-scene"
            title="3D view lost its graphics context"
            message={status === 'lost' ? 'Restarting it…' : 'It was lost again after two restarts. Leave the 3D view, or try once more.'}
            onRetry={status === 'failed' ? recovery.retry : undefined}
          />
        </div>
      )}

      {/* HUD Instructions */}
      <div className="absolute bottom-4 right-4 text-gray-500 text-xs font-mono pointer-events-none opacity-50">
          <p>WASD to Move • E/Shift Up/Down • Esc to Exit</p>
      </div>
    </div>
  );
});
