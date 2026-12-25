import React, { Suspense, useReducer } from 'react';
import { ContactShadows, Float, PerformanceMonitor, Stars } from '@react-three/drei';
import { CameraRig } from './studio3d/CameraRig';
import { Panel } from './studio3d/Panel';
import { StudioCanvas } from './studio3d/StudioCanvas';
import { StudioEnvironment } from './studio3d/StudioEnvironment';
import { useStudioQuality } from './studio3d/useStudioQuality';

interface Studio3DProps {
  header: React.ReactNode;
  sequencer: React.ReactNode;
  keyboard: React.ReactNode;
  rack: React.ReactNode;
  onExit: () => void;
}

const FLOOR_Y = -10;

// ⚡ Bolt: Added React.memo to prevent unnecessary re-renders when parent state changes.
export const Studio3D: React.FC<Studio3DProps> = React.memo(({ header, sequencer, keyboard, rack, onExit }) => {
  const { profile, dpr, reducedMotion, frameloop, adaptive, onFast, onSlow } = useStudioQuality();
  // Rendering <ContactShadows> again draws its one frame again; panels that change size ask for that.
  const [, refreshContactShadows] = useReducer((n: number) => n + 1, 0);

  return (
    <div className="w-full h-screen bg-black">
      <StudioCanvas dpr={dpr} frameloop={frameloop} shadows={profile.shadows}>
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
        <CameraRig parallax={!reducedMotion} />

        <Suspense fallback={null}>
          <group position={[0, -0.5, 0]}>
            
            {/* Header - Floating Top HUD */}
            <Float enabled={!reducedMotion} speed={2} rotationIntensity={0.1} floatIntensity={0.2}>
              <Panel position={[0, 3.5, -1]} rotation={[0.1, 0, 0]} scale={0.25} onResize={refreshContactShadows}>
                {header}
                <div className="absolute top-2 right-2">
                    <button type="button"
                        onClick={onExit}
                        aria-label="Exit 3D View"
                        className="px-4 py-2 bg-red-900/50 border border-red-500 text-red-200 rounded font-orbitron text-xs hover:bg-red-800 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-black focus-visible:ring-red-500"
                    >
                        EXIT 3D VIEW
                    </button>
                </div>
              </Panel>
            </Float>

            {/* Sequencer - Main Desk */}
            <Panel position={[0, 0, 0]} rotation={[-0.2, 0, 0]} scale={0.3} onResize={refreshContactShadows}>
              {sequencer}
            </Panel>

            {/* Keyboard - Lower Desk */}
            <Panel position={[0, -3.5, 1.5]} rotation={[-0.4, 0, 0]} scale={0.3} onResize={refreshContactShadows}>
              {keyboard}
            </Panel>

            {/* Hardware Rack - Bottom/Front */}
            <Panel position={[0, -6.5, 3]} rotation={[-0.6, 0, 0]} scale={0.3} onResize={refreshContactShadows}>
              {rack}
            </Panel>

          </group>

          {/* Floor Reflection */}
          <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, FLOOR_Y, 0]} receiveShadow>
            <circleGeometry args={[60, 48]} />
            <meshStandardMaterial color="#39424d" roughness={0.2} metalness={0.6} />
          </mesh>
          <ContactShadows position={[0, FLOOR_Y + 0.01, 0]} opacity={0.6} scale={40} blur={2} far={4} resolution={profile.contactShadowSize} frames={1} />
        </Suspense>
      </StudioCanvas>

      {/* HUD Instructions */}
      <div className="absolute bottom-4 right-4 text-gray-500 text-xs font-mono pointer-events-none opacity-50">
          <p>WASD to Move • Shift/Space Up/Down</p>
      </div>
    </div>
  );
});
