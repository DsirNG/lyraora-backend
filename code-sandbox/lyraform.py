"""Offline GLB round-trip and textured, orthographic inspection in the isolated runner."""
import hashlib
import io
import os
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED

import numpy as np
from PIL import Image
import trimesh


def loft(rows, front, *, back=None, side=None, deform=None, segments=96, levels=96,
         resolution=(1024, 512)):
    """Cross sections [height, x, z, half-width, half-depth] in meters, ascending.
    Maps take (height, horizontal fraction -1..1) arrays and return RGB arrays.
    deform(x,y,z,angle) may return adjusted coordinates, angle zero faces +Z.
    """
    from scipy.interpolate import PchipInterpolator
    rows = np.asarray(rows, dtype=float)
    w, h = resolution
    if not (3 <= segments <= 512 and 2 <= levels <= 512 and 1 <= w <= 4096 and 1 <= h <= 4096):
        raise ValueError("Invalid loft resolution")
    bottom, top = rows[0, 0], rows[-1, 0]
    y = np.linspace(bottom, top, levels)[:, None]
    theta = np.linspace(-np.pi, np.pi, segments+1)[None, :]
    cx, cz, rx, rz = PchipInterpolator(rows[:, 0], rows[:, 1:])(y).transpose(2, 0, 1)
    x, y, z, theta = np.broadcast_arrays(cx+rx*np.sin(theta), y, cz+rz*np.cos(theta), theta)
    if deform is not None:
        x, y2, z = deform(x, y, z, theta)
    else:
        y2 = y
    vertices = np.stack([x, y2, z], -1).reshape(-1, 3)
    k = np.arange(x.size).reshape(x.shape)[:-1, :-1].ravel()
    faces = np.vstack([np.stack([k, k+1, k+segments+1], 1),
                       np.stack([k+1, k+segments+2, k+segments+1], 1)])
    uv = np.stack([theta/(2*np.pi)+.5, (y-bottom)/(top-bottom)], -1).reshape(-1, 2)
    texture = np.empty((h, w, 3), dtype=np.uint8)
    for start in range(0, h, 48):
        height, angle = np.meshgrid(np.linspace(top, bottom, h)[start:start+48],
                                    np.linspace(-np.pi, np.pi, w), indexing="ij")
        s, c = np.sin(angle), np.cos(angle)
        rgb = np.asarray(front(height, s), dtype=float)
        for fn, coord, weight in ((back, -s, .5-c*3), (side, c, (.68-abs(c))*3.8)):
            if fn is not None:
                rgb = rgb + (fn(height, coord)-rgb)*np.clip(weight, 0, 1)[..., None]
        texture[start:start+48] = np.clip(rgb, 0, 255)
    material = trimesh.visual.material.PBRMaterial(baseColorTexture=Image.fromarray(texture),
        metallicFactor=0, roughnessFactor=.8, doubleSided=True)
    return trimesh.Trimesh(vertices, faces, process=False,
        visual=trimesh.visual.TextureVisuals(uv=uv, material=material))


def _render(meshes, angle, width, height, center, span):
    # Rasterize batches of bounded screen-space boxes with barycentric UVs and a depth buffer.
    color = np.full((height * width, 3), (191, 184, 197), dtype=np.uint8)
    depth = np.full(height * width, -np.inf)
    co, si = np.cos(angle), np.sin(angle)
    rotation = np.array([[co, 0, si], [0, -1, 0], [-si, 0, co]])
    for mesh in meshes:
        points = (mesh.vertices - center) @ rotation * (height / span)
        points[:, :2] += [width / 2, height / 2]
        faces = mesh.faces
        uv = getattr(mesh.visual, "uv", None)
        material = getattr(mesh.visual, "material", None)
        texture = getattr(material, "baseColorTexture", None)
        if texture is None:
            texture = getattr(material, "image", None)
        if texture is not None and uv is not None:
            texture = np.asarray(texture.convert("RGB"))
        else:
            texture = None
            base = getattr(material, "baseColorFactor", None)
            solid = mesh.visual.to_color().face_colors if hasattr(mesh.visual, "to_color") and base is None else None
            if solid is None:
                solid = mesh.visual.face_colors if material is None else np.broadcast_to(
                    np.asarray(base if base is not None else [190, 185, 180])[:3], (len(faces), 3))
        tri = points[faces]
        start = np.maximum(0, np.ceil(tri[:, :, :2].min(1))).astype(int)
        end = np.minimum([width-1, height-1], np.floor(tri[:, :, :2].max(1))).astype(int)
        dims = np.maximum(0, end-start+1)
        counts = dims.prod(1)
        ends = counts.cumsum()
        if not len(ends):
            continue
        if ends[-1] > 40_000_000:
            raise ValueError("Excessive overdraw")
        for offset in range(0, ends[-1], 65536):
            ids = np.arange(offset, min(ends[-1], offset+65536))
            f = ends.searchsorted(ids, side="right")
            local = ids - ends[f] + counts[f]
            x = start[f, 0] + local % dims[f, 0]
            y = start[f, 1] + local // dims[f, 0]
            a, b, c = tri[f].transpose(1, 2, 0)
            u, v = b-a, c-a
            det = u[0]*v[1]-u[1]*v[0]
            denom = np.where(det == 0, 1, det)
            i = ((x-a[0])*v[1]-(y-a[1])*v[0])/denom
            j = ((y-a[1])*u[0]-(x-a[0])*u[1])/denom
            valid = (det != 0) & (i >= 0) & (j >= 0) & (i+j <= 1)
            pix = (y*width+x)[valid]
            z = (a[2]+u[2]*i+v[2]*j)[valid]
            np.maximum.at(depth, pix, z)
            visible = depth[pix] == z
            face = f[valid][visible]
            if texture is not None:
                weights = np.stack([1-i-j, i, j], 1)[valid][visible]
                st = (uv[faces[face]] * weights[:, :, None]).sum(1).clip(0, 1)
                rgb = texture[((1-st[:, 1])*(len(texture)-1)).round().astype(int),
                              (st[:, 0]*(texture.shape[1]-1)).round().astype(int)]
            else:
                rgb = solid[face, :3]
            light = .72+.28*abs(mesh.face_normals[face] @ rotation[:, 2])
            color[pix[visible]] = rgb * light[:, None]
    if not np.isfinite(depth).any():
        raise ValueError("Empty model view")
    return Image.fromarray(color.reshape(height, width, 3))


def review(scene, *, approved=None, focus=None):
    """Y up, +Z front, meters. focus = (x,y,z,vertical span) in model units."""
    raw = scene.export(file_type="glb")
    if len(raw) > 19*1024**2:
        raise ValueError("Reduce triangles or texture resolution")
    restored = trimesh.load_scene(io.BytesIO(raw), file_type="glb")
    meshes = [m for m in restored.dump() if isinstance(m, trimesh.Trimesh) and len(m.faces)]
    count = sum(len(m.faces) for m in meshes)
    if not 0 < count <= 500000 or not np.isfinite(restored.bounds).all():
        raise ValueError("Invalid mesh or over 500k faces")
    print("GLB triangles", count, "XYZ mm", restored.extents*1000)
    # Compare the reloaded geometry and material data, independent of random scene node names.
    digest = hashlib.sha256()
    for mesh in meshes:
        mat = getattr(mesh.visual, "material", None)
        for part in (mesh.vertices, mesh.faces, getattr(mesh.visual, "uv", None),
                     getattr(mat, "baseColorTexture", None), getattr(mat, "baseColorFactor", None),
                     mesh.visual.face_colors if mat is None else None):
            if part is not None:
                array = np.asarray(part)
                digest.update(str((array.shape, array.dtype)).encode())
                digest.update(array.tobytes())
    revision = digest.hexdigest()[:24]
    final = approved is not None
    if final and approved != revision:
        raise ValueError("Model changed since review. Inspect again without approved.")
    w = 640 if final else 400
    h = round(w*1.5)
    sheet = Image.new("RGB", (4*w, h))
    span = max(restored.extents[1], np.linalg.norm(restored.extents[[0,2]])*h/w)*1.06
    for k, angle in enumerate([0, .72, np.pi/2, np.pi]):
        sheet.paste(_render(meshes, angle, w, h, restored.bounds.mean(0), span), (k*w, 0))
    if not final:
        folder = Path(os.environ["SANDBOX_INSPECT_DIR"])
        sheet.save(folder/"angles.jpg", quality=92)
        if focus is not None:
            _render(meshes, .5, 512, 512, np.asarray(focus[:3]), focus[3]).save(folder/"detail.jpg", quality=94)
        print("review_id", revision)
        return revision
    preview = io.BytesIO()
    sheet.save(preview, "JPEG", quality=94)
    with ZipFile(Path(os.environ["SANDBOX_OUTPUT_DIR"])/"model.lyraform.zip", "w", ZIP_DEFLATED, compresslevel=2) as bundle:
        bundle.writestr("model.glb", raw)
        bundle.writestr("preview.jpg", preview.getvalue())
