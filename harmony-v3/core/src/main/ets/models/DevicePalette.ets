/**
 * 16-color semantic categorical device palette matching `ios-v3/AgentsAnywhere/Components/DevicePalette.swift`
 * and `web-v3/components/workbench/device-status.tsx` byte-for-byte.
 */
export class DeviceSwatch {
  public readonly id: string;
  public readonly label: string;
  public readonly lightHex: string;
  public readonly darkHex: string;

  public constructor(id: string, label: string, lightHex: string, darkHex: string) {
    this.id = id;
    this.label = label;
    this.lightHex = lightHex;
    this.darkHex = darkHex;
  }

  public color(isDark: boolean): string {
    return isDark ? this.darkHex : this.lightHex;
  }
}

export class DevicePalette {
  public static readonly DEFAULT_FALLBACK_COUNT: number = 8;

  public static readonly ALL: Array<DeviceSwatch> = [
    new DeviceSwatch("emerald", "翠绿", "#0FA675", "#33D499"),
    new DeviceSwatch("blue", "海蓝", "#2678EB", "#61A6FA"),
    new DeviceSwatch("violet", "紫罗兰", "#7D54E8", "#A68AFA"),
    new DeviceSwatch("amber", "琥珀", "#D98C0F", "#FABF2E"),
    new DeviceSwatch("rose", "玫红", "#E0476B", "#F5708C"),
    new DeviceSwatch("orange", "暖橙", "#E86E1F", "#FA913D"),
    new DeviceSwatch("green", "青绿", "#21AD4A", "#4DD970"),
    new DeviceSwatch("crimson", "绯红", "#D12E3D", "#F25C66"),
    new DeviceSwatch("teal", "青瓷", "#0D9487", "#2ED4BF"),
    new DeviceSwatch("cyan", "湖青", "#0891B3", "#21D4ED"),
    new DeviceSwatch("sky", "晴空", "#0385C7", "#38BDF7"),
    new DeviceSwatch("indigo", "靛蓝", "#4F45E6", "#828CF7"),
    new DeviceSwatch("purple", "丁香紫", "#9433EB", "#BF85FC"),
    new DeviceSwatch("fuchsia", "品红", "#BF26D4", "#E878FA"),
    new DeviceSwatch("lime", "青柠", "#66A30D", "#A3E636"),
    new DeviceSwatch("yellow", "明黄", "#C98A05", "#FACC14"),
  ];

  public static resolve(deviceId: string, customColorId?: string): DeviceSwatch {
    if (customColorId !== undefined && customColorId.length > 0) {
      for (let i = 0; i < DevicePalette.ALL.length; i++) {
        if (DevicePalette.ALL[i].id === customColorId) {
          return DevicePalette.ALL[i];
        }
      }
    }
    let hash: number = 0;
    for (let i = 0; i < deviceId.length; i++) {
      hash = (Math.imul(hash, 31) + deviceId.charCodeAt(i)) >>> 0;
    }
    return DevicePalette.ALL[hash % DevicePalette.DEFAULT_FALLBACK_COUNT];
  }
}
