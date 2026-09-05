const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

const root = path.resolve(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
const main = read("js/main.js");
const conversion = main.slice(
  main.indexOf("function ApplyUnitConversion("),
  main.indexOf("// Settings: global altitude/speed")
);

// DOM fixtures isolate mission parsing and UI updates from browser/map libraries.
function element(name, text = "", children = []) {
  return {
    nodeName: name,
    localName: name.split(":").pop(),
    textContent: text,
    getElementsByTagName(tag) {
      return children.flatMap((child) => [
        ...(tag === "*" || child.nodeName === tag ? [child] : []),
        ...child.getElementsByTagName(tag),
      ]);
    },
  };
}

function setup(units = "metric") {
  const labels = {};
  const inputs = {};
  for (const match of read("index.html").matchAll(/<label[^>]*for="([^"]+)"[^>]*>([^<]*)<\/label>/g)) {
    labels[match[1]] = { textContent: match[2] };
  }
  const context = {
    console,
    SettingsState: { units, globalAlt: 50, globalSpeed: 5, rthHeight: 100, safeTakeoffHeight: 20 },
    METERS_PER_FOOT: 0.3048,
    Waypoints: [],
    SelectedIds: new Set(),
    ExportPathModeSelect: null,
    MapObj: null,
    RenderAll() {},
    PushHistory() {},
    document: {
      querySelector(selector) { return labels[selector.match(/for="([^"]+)"/)[1]] || null; },
      getElementById(id) { return inputs[id] || null; },
    },
    AddWaypoint(lat, lon) {
      const wp = { Lat: lat, Lon: lon };
      context.Waypoints.push(wp);
      return wp;
    },
    DOMParser: class {
      parseFromString(text) {
        assert.equal(text, "speed-fixture");
        return element("document", "", [element("Placemark", "", [
          element("wpml:index", "0"),
          element("Point", "", [element("coordinates", "4,52")]),
          element("wpml:executeHeight", "120"),
          element("wpml:waypointSpeed", "10"),
        ])]);
      }
    },
  };
  for (const name of new Set(conversion.match(/\b\w+Input\b/g))) context[name] = null;
  for (const id of ["RthHeightInput", "SafeTakeoffHeightInput"]) {
    inputs[id] = context[id] = { value: "" };
  }
  vm.createContext(context);
  for (const file of ["js/helpers.js", "js/export.js"]) vm.runInContext(read(file), context);
  vm.runInContext(conversion, context);
  context.clearWaypointsForImport = () => { context.Waypoints.length = 0; };
  function switchUnits(next) {
    context.ApplyUnitConversion(context.SettingsState.units, next);
    context.SettingsState.units = next;
    context.UpdateDistanceLabels();
  }
  return { context, labels, inputs, switchUnits };
}

for (const units of ["metric", "imperial"]) {
  test(`WPML 10 m/s survives import and export in ${units}`, () => {
    const { context: c } = setup(units);
    const coords = c.extractWaypointsFromWpml("", "speed-fixture");
    c.applyImportedWaypoints(coords, null);
    const wp = c.Waypoints[0];
    assert.equal(wp.UseGlobalSpeed, false);
    assert.ok(Math.abs(wp.Speed - (units === "imperial" ? 22.369362920544 : 10)) < 1e-9);
    assert.equal(c.formatWpmlNumber(c.getWaypointSpeedMs(wp, 5), 2), "10.00");
  });

  test(`CSV speed stays in the selected ${units} display units`, () => {
    const { context: c } = setup(units);
    c.applyImportedWaypoints(c.extractWaypointsFromCsv("latitude,longitude,speed\n52,4,10"), null);
    assert.equal(c.Waypoints[0].Speed, 10);
  });
}

test("Imported speed survives switching units both ways", () => {
  const { context: c, switchUnits } = setup();
  c.applyImportedWaypoints(c.extractWaypointsFromWpml("", "speed-fixture"), null);
  for (const units of ["imperial", "metric"]) {
    switchUnits(units);
    assert.equal(c.formatWpmlNumber(c.getWaypointSpeedMs(c.Waypoints[0], 5), 2), "10.00");
  }
});

test("Height labels, limits and exported metres survive unit switches", () => {
  const { context: c, labels, inputs, switchUnits } = setup();
  for (const units of ["metric", "imperial", "metric"]) {
    switchUnits(units);
    const imperial = units === "imperial";
    const unit = imperial ? "ft" : "m";
    assert.equal(labels.RthHeightInput.textContent, `RTH height (${unit})`);
    assert.equal(labels.SafeTakeoffHeightInput.textContent, `Safe takeoff height (${unit})`);
    assert.equal(inputs.RthHeightInput.min, imperial ? "6.562" : "2");
    assert.equal(inputs.SafeTakeoffHeightInput.min, imperial ? "3.937" : "1.2");
    assert.equal(inputs.RthHeightInput.max, imperial ? "4921.26" : "1500");
    assert.equal(inputs.SafeTakeoffHeightInput.max, inputs.RthHeightInput.max);
    assert.equal(inputs.RthHeightInput.step, imperial ? "any" : "1");
    assert.equal(inputs.SafeTakeoffHeightInput.step, imperial ? "any" : "0.1");
    if (imperial) {
      assert.equal(inputs.RthHeightInput.value, "328.084");
      assert.equal(inputs.SafeTakeoffHeightInput.value, "65.617");
    }
    const xml = c.buildWpmlMissionConfig("");
    assert.match(xml, /<wpml:globalRTHHeight>100\.0<\//);
    assert.match(xml, /<wpml:takeOffSecurityHeight>20\.0<\//);
  }
});

test("Edited imperial heights export feet as metres", () => {
  const { context: c, labels } = setup("imperial");
  c.UpdateDistanceLabels();
  assert.equal(labels.RthHeightInput.textContent, "RTH height (ft)");
  c.SettingsState.rthHeight = 100;
  c.SettingsState.safeTakeoffHeight = 50;
  const xml = c.buildWpmlMissionConfig("");
  assert.match(xml, /<wpml:globalRTHHeight>30\.5<\//);
  assert.match(xml, /<wpml:takeOffSecurityHeight>15\.2<\//);
});
