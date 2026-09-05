const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

// Minimal DOM fixtures exercise application logic without map/browser dependencies.
function node(name, text = "", children = []) {
  return {
    nodeName: name, localName: name.split(":").pop(), textContent: String(text),
    getElementsByTagName(tag) {
      return children.flatMap(child => [
        ...(tag === "*" || child.nodeName === tag ? [child] : []),
        ...child.getElementsByTagName(tag),
      ]);
    },
  };
}
const wpml = (name, text) => node(`wpml:${name}`, text);
const doc = (...children) => node("document", "", children);
const pm = (index, ...children) => node("Placemark", "", [
  wpml("index", index), node("Point", "", [node("coordinates", `${4 + index},52`)]),
  wpml("executeHeight", 120), ...children,
]);
const heading = (mode, angle = 0) => node("wpml:waypointHeadingParam", "", [
  wpml("waypointHeadingMode", mode), wpml("waypointHeadingAngle", angle),
]);
const rotate = (func, pitch, ...extra) => node("wpml:action", "", [
  wpml("actionActuatorFunc", func), wpml("gimbalPitchRotateAngle", pitch), ...extra,
]);
const segment = (start, end, pitch, trigger = "betweenAdjacentPoints") => node("wpml:actionGroup", "", [
  wpml("actionGroupStartIndex", start), wpml("actionGroupEndIndex", end),
  wpml("actionTriggerType", trigger), rotate("gimbalEvenlyRotate", pitch),
]);

function setup(documents) {
  const c = {
    console, Waypoints: [], SelectedIds: new Set(), NextWaypointId: 1,
    DEFAULT_HEADING: 0, DEFAULT_GIMBAL: 0, METERS_PER_FOOT: 0.3048,
    SettingsState: { units: "metric", globalAlt: 50, globalSpeed: 5, rthHeight: 100, safeTakeoffHeight: 20 },
    ExportPathModeSelect: { value: "straight" }, MapObj: null,
    RenderAll() {}, PushHistory() {},
    DOMParser: class {
      parseFromString(text) { assert.ok(documents[text], `Unknown fixture: ${text}`); return documents[text]; }
    },
  };
  vm.createContext(c);
  for (const file of ["helpers.js", "waypoints.js", "export.js"]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, "../js", file), "utf8"), c);
  }
  c.clearWaypointsForImport = () => { c.Waypoints.length = 0; };
  c.import = (template = "", waylines = "mission") => {
    c.applyImportedWaypoints(c.extractWaypointsFromWpml(template, waylines), "straight");
  };
  return c;
}

test("Route-following and explicit north headings remain distinct in both exported files", () => {
  const c = setup({ mission: doc(
    pm(0, heading("followWayline", 90)), pm(1, heading("smoothTransition", 0)),
    pm(2, heading("smoothTransition", -90)),
  ) });
  c.import();
  assert.equal(c.Waypoints[0].Heading, null);
  assert.equal(c.Waypoints[1].Heading, 0);
  assert.equal(c.Waypoints[2].Heading, -90);
  for (const xml of [c.buildWpmlTemplateKml(), c.buildWpmlWaylines()]) {
    const points = [...xml.matchAll(/<Placemark>([\s\S]*?)<\/Placemark>/g)].map(m => m[1]);
    assert.match(points[0], /<wpml:waypointHeadingMode>followWayline<\//);
    assert.doesNotMatch(points[0], /<wpml:waypointHeadingAngle>/);
    assert.match(points[1], /<wpml:waypointHeadingAngle>0\.0<\//);
    assert.match(points[2], /<wpml:waypointHeadingAngle>-90\.0<\//);
  }
});

test("Template global followWayline is inherited when execution heading is absent", () => {
  const global = node("wpml:globalWaypointHeadingParam", "", [wpml("waypointHeadingMode", "followWayline")]);
  const c = setup({ template: doc(global, pm(0, wpml("useGlobalHeadingParam", 1))), mission: doc(pm(0)) });
  c.import("template");
  assert.equal(c.Waypoints[0].Heading, null);
});

test("Resolved execution heading takes priority over template global heading", () => {
  const c = setup({
    template: doc(node("wpml:globalWaypointHeadingParam", "", [wpml("waypointHeadingMode", "followWayline")]), pm(0, wpml("useGlobalHeadingParam", 1))),
    mission: doc(pm(0, heading("smoothTransition", 45))),
  });
  c.import("template");
  assert.equal(c.Waypoints[0].Heading, 45);
});

test("Missing or blank headings export automatic mode, but zero is a custom angle", () => {
  const c = setup({});
  for (const value of [null, undefined, "", " "]) {
    assert.match(c.buildWpmlHeadingParam("", value), /followWayline/);
  }
  for (const value of [0, "0"]) assert.match(c.buildWpmlHeadingParam("", value), /smoothTransition/);
});

test("Automatic heading survives CSV round-trip and explicit editing", () => {
  const c = setup({ mission: doc(pm(0, heading("followWayline"))) });
  c.import();
  const csv = c.buildCsvForWaypoints();
  c.Waypoints.length = 0;
  c.applyImportedWaypoints(c.extractWaypointsFromCsv(csv), "straight");
  assert.equal(c.Waypoints[0].Heading, null);
  c.Waypoints[0].Heading = 90;
  assert.match(c.buildWpmlWaylines(), /<wpml:waypointHeadingAngle>90\.0<\//);
});

test("Interpolation targets the ending waypoint and exports that arrival angle", () => {
  const c = setup({ mission: doc(pm(0, segment(0, 1, -60)), pm(1)) });
  c.import();
  assert.equal(c.Waypoints[0].Gimbal, 0);
  assert.equal(c.Waypoints[1].Gimbal, -60);
  const points = [...c.buildWpmlWaylines().matchAll(/<Placemark>([\s\S]*?)<\/Placemark>/g)];
  assert.match(points[0][1], /<wpml:gimbalPitchRotateAngle>0\.0<\//);
  assert.match(points[1][1], /<wpml:gimbalPitchRotateAngle>-60\.0<\//);
});

test("Chained interpolation uses waypoint indices, not XML order", () => {
  const c = setup({ mission: doc(pm(2), pm(0, segment(0, 1, -30)), pm(1, segment(1, 2, -60))) });
  c.import();
  assert.equal(c.Waypoints.map(w => w.Gimbal).join(","), "0,-30,-60");
});

test("An explicit destination pitch, including zero, overrides an incoming interpolation", () => {
  for (const pitch of [0, -10]) {
    const c = setup({ mission: doc(pm(0, segment(0, 1, -60)), pm(1, rotate("gimbalRotate", pitch, wpml("gimbalPitchRotateEnable", 1)))) });
    c.import();
    assert.equal(c.Waypoints[1].Gimbal, pitch);
  }
});

test("Disabled destination pitch does not override an incoming interpolation", () => {
  const c = setup({ mission: doc(pm(0, segment(0, 1, -60)), pm(1, rotate("gimbalRotate", 0, wpml("gimbalPitchRotateEnable", 0)))) });
  c.import();
  assert.equal(c.Waypoints[1].Gimbal, -60);
});

test("Incoming execution pitch overrides template pitch, while source retains template pitch", () => {
  const c = setup({
    template: doc(pm(0, wpml("gimbalPitchAngle", -20)), pm(1, wpml("gimbalPitchAngle", -15))),
    mission: doc(pm(0, segment(0, 1, -60)), pm(1)),
  });
  c.import("template");
  assert.equal(c.Waypoints.map(w => w.Gimbal).join(","), "-20,-60");
});

test("Template-only interpolation is assigned to its destination", () => {
  const c = setup({ template: doc(pm(0, segment(0, 1, -45)), pm(1)) });
  c.import("template", "");
  assert.equal(c.Waypoints.map(w => w.Gimbal).join(","), "0,-45");
});

test("Malformed or unrelated interpolation groups do not alter waypoint pitches", () => {
  for (const group of [segment(0, "", -60), segment(0, "bad", -60), segment(0, 99, -60), segment(0, 1, -60, "reachPoint")]) {
    const c = setup({ mission: doc(pm(0, group), pm(1)) });
    c.import();
    assert.equal(c.Waypoints.map(w => w.Gimbal).join(","), "0,0");
  }
});
