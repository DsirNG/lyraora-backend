import { exportMesh } from "sculta-3d";

// Only emit numeric arguments and fixed operations. Never evaluate user-supplied Pipe.
const primitives = new Map([["box",3], ["cyl",2], ["cone",3], ["sphere",1]]);
function vector(values, length, min, max) {
  if (!Array.isArray(values) || values.length !== length ||
      !values.every(v => Number.isFinite(v) && v >= min && v <= max)) throw new Error("Invalid dimensions");
  return values.map(v => Number(v.toFixed(4))).join(",");
}

export function compile(model) {
  if (!Array.isArray(model?.parts) || !model.parts.length || model.parts.length > 20) throw new Error("Expected 1-20 parts");
  const steps = model.parts.map(({ shape, size, at, rot, op = "add" }, index) => {
    if (!primitives.has(shape) || !["add","cut"].includes(op) || (!index && op !== "add")) throw new Error("Invalid shape or operation");
    const dimensions = vector(size, primitives.get(shape), 0.01, 2000);
    const position = vector(at ?? [0,0,0], 3, -2000, 2000);
    const rotation = vector(rot ?? [0,0,0], 3, -360, 360);
    const resolution = shape === "box" ? "" : shape === "sphere" ? ",segs=16,rings=8" : ",segs=32";
    const solid = `${shape}(${dimensions}${resolution},rot=(${rotation}),at=(${position}))`;
    return index ? ` | ${op}(${solid})` : solid;
  });
  return `units("mm")\npart = ${steps.join("")} | color(${vector(model.color ?? [0.21,0.57,0.83],3,0,1)})`;
}

export default {
  async fetch(request, env) {
    if (!env?.INTERNAL_SERVICE_TOKEN || request.headers.get("x-dinqor-service-token") !== env.INTERNAL_SERVICE_TOKEN) {
      return new Response(null, {status:403});
    }
    const format = new URL(request.url).pathname.replace(/^\/v1\//, "");
    if (request.method !== "POST" || !["glb","stl"].includes(format)) return new Response(null,{status:404});
    try {
      const raw = await request.text();
      if (raw.length > 8000) return new Response(null,{status:413});
      const bytes = await exportMesh(compile(JSON.parse(raw)), format);
      if (bytes.length > 2000000) return new Response(null,{status:413});
      const view = new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
      if (format === "glb") {
        const info = JSON.parse(new TextDecoder().decode(bytes.subarray(20,20+view.getUint32(12,true))));
        const primitive = info.meshes[0].primitives[0];
        const pos = info.accessors[primitive.attributes.POSITION];
        if (pos.count < 3 || !pos.max.every((v,i) => Number.isFinite(v) && v > pos.min[i])) throw new Error("Empty model");
      } else if (bytes.length < 134 || bytes.length !== 84 + view.getUint32(80,true)*50) throw new Error("Invalid STL");
      return new Response(bytes,{headers:{"content-type":format === "glb" ? "model/gltf-binary" : "model/stl",
        "cache-control":"private, no-store","x-content-type-options":"nosniff"}});
    } catch { return new Response(null,{status:422}); }
  }
};
