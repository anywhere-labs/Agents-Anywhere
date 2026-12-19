#!/usr/bin/env node
/**
 * Build, sign (using HarmonyOS SDK local debug key for the connected emulator UDID),
 * install, and launch `dev.agentsanywhere.v3/EntryAbility` on the active HarmonyOS emulator.
 *
 * Usage:
 *   node harmony-v3/scripts/run-emulator.mjs [--screenshot /path/to/out.png] [--no-launch]
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE_DIR = path.resolve(THIS_DIR, "..");
const BUNDLE_NAME = "dev.agentsanywhere.v3";

function resolveDevEco() {
  const devEcoHome = process.env.DEVECO_HOME || "/Applications/DevEco-Studio.app/Contents";
  const sdkHome = process.env.DEVECO_SDK_HOME || path.join(devEcoHome, "sdk");
  const toolchains = path.join(sdkHome, "default/openharmony/toolchains");
  const javaHome = process.env.JAVA_HOME || path.join(devEcoHome, "jbr/Contents/Home");
  const env = {
    ...process.env,
    DEVECO_HOME: devEcoHome,
    DEVECO_SDK_HOME: sdkHome,
    JAVA_HOME: javaHome,
    PATH: [
      path.join(javaHome, "bin"),
      path.join(devEcoHome, "tools/node/bin"),
      path.join(devEcoHome, "tools/ohpm/bin"),
      path.join(devEcoHome, "tools/hvigor/bin"),
      toolchains,
      path.join(devEcoHome, "tools/emulator"),
      process.env.PATH || "",
    ].join(path.delimiter),
  };
  return {
    env,
    hdc: path.join(toolchains, "hdc"),
    libDir: path.join(toolchains, "lib"),
    hvigorw: path.join(devEcoHome, "tools/hvigor/bin/hvigorw"),
    ohpm: path.join(devEcoHome, "tools/ohpm/bin/ohpm"),
    java: path.join(javaHome, "bin/java"),
    keytool: path.join(javaHome, "bin/keytool"),
    emulator: path.join(devEcoHome, "tools/emulator/Emulator"),
  };
}

function main() {
  const args = process.argv.slice(2);
  let screenshotPath = null;
  let noLaunch = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--screenshot" && args[i + 1]) {
      screenshotPath = path.resolve(args[++i]);
    } else if (args[i] === "--no-launch") {
      noLaunch = true;
    }
  }

  const tools = resolveDevEco();
  const targetsRaw = execFileSync(tools.hdc, ["list", "targets"], { encoding: "utf8", env: tools.env }).trim();
  const targets = targetsRaw
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== "[Empty]");
  if (targets.length === 0) {
    throw new Error("No HarmonyOS emulator/device found via `hdc list targets`.");
  }
  const target = process.env.OHOS_TARGET || targets[0];

  const udidOut = execFileSync(tools.hdc, ["-t", target, "shell", "bm get --udid"], {
    encoding: "utf8",
    env: tools.env,
  });
  const udid = udidOut
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find((s) => /^[0-9A-Fa-f]{32,}$/.test(s));
  if (!udid) {
    throw new Error(`Could not parse UDID: ${udidOut}`);
  }

  console.log("1/4 Installing ohpm dependencies and building entry HAP...");
  execFileSync(tools.ohpm, ["install", "--all"], { cwd: WORKSPACE_DIR, env: tools.env, stdio: "inherit" });
  execFileSync(
    tools.hvigorw,
    [
      "--mode",
      "module",
      "-p",
      "module=entry@default",
      "-p",
      "product=default",
      "-p",
      "buildMode=debug",
      "assembleHap",
      "--no-daemon",
    ],
    { cwd: WORKSPACE_DIR, env: tools.env, stdio: "inherit" },
  );

  const unsignedHap = path.join(WORKSPACE_DIR, "entry/build/default/outputs/default/entry-default-unsigned.hap");
  if (!fs.existsSync(unsignedHap)) {
    throw new Error(`Expected unsigned HAP at ${unsignedHap}`);
  }

  const signDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-harmony-sign-"));
  try {
    console.log(`2/4 Signing entry HAP for UDID ${udid.slice(0, 12)}...`);
    const tpl = JSON.parse(fs.readFileSync(path.join(tools.libDir, "UnsgnedDebugProfileTemplate.json"), "utf8"));
    const nowSec = Math.floor(Date.now() / 1000);
    tpl.validity["not-before"] = nowSec - 86400;
    tpl.validity["not-after"] = nowSec + 365 * 86400;
    tpl["bundle-info"]["bundle-name"] = BUNDLE_NAME;
    tpl["debug-info"]["device-ids"] = [udid];
    const profileJson = path.join(signDir, "profile.json");
    fs.writeFileSync(profileJson, JSON.stringify(tpl, null, 2));

    const p7b = path.join(signDir, "aa.p7b");
    const keystore = path.join(tools.libDir, "OpenHarmony.p12");
    const signJar = path.join(tools.libDir, "hap-sign-tool.jar");

    execFileSync(
      tools.java,
      [
        "-jar",
        signJar,
        "sign-profile",
        "-keyAlias",
        "openharmony application profile debug",
        "-signAlg",
        "SHA256withECDSA",
        "-mode",
        "localSign",
        "-profileCertFile",
        path.join(tools.libDir, "OpenHarmonyProfileDebug.pem"),
        "-inFile",
        profileJson,
        "-keystoreFile",
        keystore,
        "-outFile",
        p7b,
        "-keyPwd",
        "123456",
        "-keystorePwd",
        "123456",
      ],
      { env: tools.env, stdio: "inherit" },
    );

    const exportCert = (alias) =>
      execFileSync(
        tools.keytool,
        ["-exportcert", "-rfc", "-alias", alias, "-keystore", keystore, "-storetype", "PKCS12", "-storepass", "123456"],
        { encoding: "utf8", env: tools.env },
      );
    const certChain = path.join(signDir, "app-chain.cer");
    fs.writeFileSync(
      certChain,
      `${tpl["bundle-info"]["development-certificate"]}\n${exportCert("openharmony application ca")}\n${exportCert("openharmony application root ca")}`,
    );

    const signedHap = path.join(signDir, "entry-signed.hap");
    execFileSync(
      tools.java,
      [
        "-jar",
        signJar,
        "sign-app",
        "-keyAlias",
        "openharmony application release",
        "-signAlg",
        "SHA256withECDSA",
        "-mode",
        "localSign",
        "-appCertFile",
        certChain,
        "-profileFile",
        p7b,
        "-inFile",
        unsignedHap,
        "-keystoreFile",
        keystore,
        "-outFile",
        signedHap,
        "-keyPwd",
        "123456",
        "-keystorePwd",
        "123456",
        "-signCode",
        "1",
      ],
      { env: tools.env, stdio: "inherit" },
    );

    console.log("3/4 Installing signed HAP on emulator...");
    execFileSync(tools.hdc, ["-t", target, "install", "-r", signedHap], { env: tools.env, stdio: "inherit" });
  } finally {
    fs.rmSync(signDir, { recursive: true, force: true });
  }

  if (!noLaunch) {
    console.log("4/4 Launching Agents Anywhere on emulator...");
    execFileSync(tools.hdc, ["-t", target, "shell", `aa force-stop ${BUNDLE_NAME} || true`], {
      env: tools.env,
      stdio: "ignore",
    });
    execFileSync(tools.hdc, ["-t", target, "shell", `aa start -a EntryAbility -b ${BUNDLE_NAME}`], {
      env: tools.env,
      stdio: "inherit",
    });
  }

  if (screenshotPath) {
    execFileSync("sleep", ["2"]);
    fs.mkdirSync(path.dirname(screenshotPath), { recursive: true });
    execFileSync(tools.hdc, ["-t", target, "shell", "snapshot_display -f /data/local/tmp/aa_screen.jpeg"], {
      env: tools.env,
      stdio: "inherit",
    });
    execFileSync(tools.hdc, ["-t", target, "file", "recv", "/data/local/tmp/aa_screen.jpeg", screenshotPath], {
      env: tools.env,
      stdio: "inherit",
    });
    console.log(`Saved screenshot to ${screenshotPath}`);
  }
}

main();
