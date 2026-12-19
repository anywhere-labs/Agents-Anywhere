import { preferences } from "@kit.ArkData";
import { common } from "@kit.AbilityKit";

/**
 * Private on-device credential & preference store scoped to the app's EL2 sandbox.
 * Never exposed to ArkWeb / JS.
 */
export class SecretStore {
  private readonly prefs: preferences.Preferences;

  private constructor(prefs: preferences.Preferences) {
    this.prefs = prefs;
  }

  public static async open(context: common.Context, name: string = "aa_v3_secure"): Promise<SecretStore> {
    const prefs: preferences.Preferences = await preferences.getPreferences(context, name);
    return new SecretStore(prefs);
  }

  public getString(key: string): string | undefined {
    const raw: preferences.ValueType = this.prefs.getSync(key, "");
    if (typeof raw === "string" && raw.length > 0) {
      return raw;
    }
    return undefined;
  }

  public async setString(key: string, value: string): Promise<void> {
    this.prefs.putSync(key, value);
    await this.prefs.flush();
  }

  public async remove(key: string): Promise<void> {
    this.prefs.deleteSync(key);
    await this.prefs.flush();
  }
}
