# 3D model provenance

These GLB files were made for the dashboard. This page documents their origins; it does not apply the repository's code license to the models. The [third-party asset list](THIRD-PARTY.md) covers the imported furniture pack and fonts.

- `frontend/src/twin/assets/blender/`: `bookcase_bamboo.glb`, `cat.glb`, `dog.glb`, `plant1.glb`, `plant2.glb`, `plant3.glb`, and `poc_blob.glb` came from the project's procedural Blender modeling workflow. The shipped GLBs contain geometry and materials, with no image textures or external resource references.
- `frontend/src/twin/assets/ccore/boat_laser.glb`: modeled with CCORE GLB-3D-Coder using a visual reference as loose inspiration, then exported from Three.js. The GLB includes two small sail-marking images, not the reference photo. It does not reference external resources. The reference image and model weights are not distributed here. The release export omits one malformed mesh with non-finite vertex and transform data; the remaining geometry, materials, and both embedded images were preserved.
