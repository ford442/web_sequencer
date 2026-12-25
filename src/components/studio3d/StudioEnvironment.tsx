/**
 * What the metal floor reflects: a few soft boxes in the dark, rendered once
 * into the scene's environment map. Nothing is downloaded, so it works offline
 * and under COEP. Built here rather than with drei's `<Environment>`, which
 * brings its EXR, HDR and gain-map loaders along whether or not they are used.
 */
import { useThree } from '@react-three/fiber';
import { useLayoutEffect } from 'react';
import { Color, DoubleSide, Mesh, MeshBasicMaterial, PlaneGeometry, PMREMGenerator, Scene } from 'three';

interface SoftBox {
    color: string;
    intensity: number;
    position: [number, number, number];
    size: [number, number];
}

/** Behind and above the stage, where the floor in view mirrors them. */
const SOFT_BOXES: readonly SoftBox[] = [
    { color: '#06b6d4', intensity: 4, position: [-9, 7, -14], size: [1.2, 9] },
    { color: '#a855f7', intensity: 4, position: [9, 7, -14], size: [1.2, 9] },
    { color: '#dbeafe', intensity: 1.5, position: [0, 6, -14], size: [12, 0.8] },
    { color: '#ffffff', intensity: 0.8, position: [0, 14, -8], size: [16, 3] },
];

export function StudioEnvironment() {
    const get = useThree((state) => state.get);

    useLayoutEffect(() => {
        const { gl, scene, invalidate } = get();
        const room = new Scene();
        const plane = new PlaneGeometry();
        const boxes = SOFT_BOXES.map(({ color, intensity, position, size }) => {
            const material = new MeshBasicMaterial({
                color: new Color(color).multiplyScalar(intensity), side: DoubleSide, toneMapped: false,
            });
            const box = new Mesh(plane, material);
            box.position.set(...position);
            box.scale.set(size[0], size[1], 1);
            box.lookAt(0, 0, 0);
            room.add(box);
            return material;
        });

        let map: ReturnType<PMREMGenerator['fromScene']> | null = null;
        const render = () => {
            map?.dispose();
            const generator = new PMREMGenerator(gl);
            map = generator.fromScene(room, 0.03);
            generator.dispose();
            scene.environment = map.texture;
            invalidate();
        };
        render();
        // The map lives only on the GPU: a restored context has an empty one.
        gl.domElement.addEventListener('webglcontextrestored', render);

        return () => {
            gl.domElement.removeEventListener('webglcontextrestored', render);
            scene.environment = null;
            map?.dispose();
            plane.dispose();
            for (const material of boxes) material.dispose();
        };
    }, [get]);

    return null;
}
