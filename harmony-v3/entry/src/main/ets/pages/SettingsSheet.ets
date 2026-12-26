import { DevicePalette, DeviceSwatch, ListDevicesResponseDeviceRecord, PinnedDeviceRecord } from "@aa/core";
import { AppSymbol } from "../components/AppSymbol";
import { SheetHeader } from "../components/SheetHeader";
import { UnderlinedTextField } from "../components/UnderlinedTextField";
import { AppearanceMode, AppStore, HELP_CENTER_URL, MainDestination } from "../state/AppStore";
import { AppMetrics, AppTheme } from "../theme/AppTheme";
import { AppGlassButton } from "../uikit/GlassButtons";
import { STORAGE_KEY_CUSTOM_LIQUID_GLASS } from "../uikit/GlassMaterial";
import {
  GroupedDivider,
  GroupedNavigationRow,
  GroupedSection,
  GroupedToggleRow,
} from "../uikit/InsetGroupedList";
import { PillStopSlider } from "../uikit/PillStopSlider";

/**
 * Page 6 — 1:1 iOS `.insetGrouped` + native HarmonyOS `Navigation(NavPathStack)` port of
 * `ios-v3/AgentsAnywhere/Views/AccountSettingsSheet.swift`:
 * - Uses native `Navigation` + `NavDestination` for genuine system push/pop slide transitions
 *   and swipe-back gestures across all subpages (`account`, `general`, `appearance`, `language`,
 *   `encryption`, `about`, `privacy`).
 * - `#F3F3F5` (light) / `#000000` (dark) inset-grouped canvas with `24vp` `#FFFFFF`/`#141414` cards
 *   via `uikit/InsetGroupedList` + native monochrome `Toggle` + concentric `PillStopSlider`.
 */
@Component
export struct AccountSettingsSheet {
  @StorageLink("aa_store_rev") storeRev: number = 0;
  @StorageLink("aa_system_dark") systemDark: boolean = false;
  @StorageLink(STORAGE_KEY_CUSTOM_LIQUID_GLASS) customLiquidGlass: boolean = true;
  onDismiss: () => void = () => {};
  onNavigate: (dest: MainDestination) => void = () => {};

  private readonly navStack: NavPathStack = new NavPathStack();
  @State private signingOut: boolean = false;
  @State private notificationsEnabled: boolean = false;
  @State private hapticsEnabled: boolean = true;
  @State private sendOnEnter: boolean = true;
  @State private defaultEffortIndex: number = 2;

  private readonly effortLabels: Array<string> = ["低", "中", "高", "极高"];

  aboutToAppear(): void {
    this.notificationsEnabled = AppStore.getInstance().notificationsEnabled;
  }

  private isDark(): boolean {
    const _r: number = this.storeRev;
    const _s: boolean = this.systemDark;
    return AppStore.getInstance().isDarkEffective();
  }

  private appearanceLabel(mode: AppearanceMode): string {
    if (mode === "light") {
      return "浅色";
    }
    if (mode === "dark") {
      return "深色";
    }
    return "跟随系统";
  }

  private localeLabel(loc: string): string {
    return loc === "en" ? "English" : "简体中文";
  }

  private userInitial(): string {
    const u = AppStore.getInstance().user;
    if (u !== null) {
      return u.initials;
    }
    return "A";
  }

  private accountHeroSubtitle(): string {
    const url: string = AppStore.getInstance().serverUrl;
    if (url.includes("agents-anywhere.com")) {
      return "Anywhere Cloud";
    }
    return url.replace("https://", "").replace("http://", "").replace("/api/control", "");
  }

  private push(name: string): void {
    this.navStack.pushPath({ name: name });
  }

  @Builder
  private buildRootPage() {
    Column() {
      SheetHeader({
        title: "设置",
        largeTitle: true,
        showBack: false,
        isDark: this.isDark(),
        onClose: () => this.onDismiss(),
      })

      Scroll() {
        Column({ space: 14 }) {
          // Account Hero Card
          Row({ space: 14 }) {
            Column() {
              Text(this.userInitial())
                .fontSize(22)
                .fontWeight(600)
                .fontColor(AppTheme.primaryControlForeground(this.isDark()))
            }
            .width(52)
            .height(52)
            .borderRadius(26)
            .backgroundColor(AppTheme.primaryControlBackground(this.isDark()))
            .justifyContent(FlexAlign.Center)
            .alignItems(HorizontalAlign.Center)

            Column({ space: 2 }) {
              Text(AppStore.getInstance().user?.label ?? "工作区账号")
                .fontSize(20)
                .fontWeight(600)
                .fontColor(AppTheme.primaryText(this.isDark()))
                .maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
              Text(AppStore.getInstance().user?.email ?? "")
                .fontSize(14)
                .fontColor(AppTheme.secondaryText(this.isDark()))
                .maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
              Text(this.accountHeroSubtitle())
                .fontSize(12)
                .fontColor(AppTheme.tertiaryText(this.isDark()))
                .maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
            }
            .layoutWeight(1)
            .alignItems(HorizontalAlign.Start)

            AppSymbol({
              name: "chevron.right",
              iconSize: 15,
              iconColor: AppTheme.tertiaryText(this.isDark()),
            })
          }
          .width("100%")
          .padding({ left: 16, right: 16, top: 14, bottom: 14 })
          .borderRadius(AppMetrics.SHEET_CARD_CORNER_RADIUS)
          .backgroundColor(AppTheme.groupedCard(this.isDark()))
          .onClick(() => this.push("account"))

          // Group 1: 账号与云端
          GroupedSection({ header: "账号与云端", isDark: this.isDark() }) {
            GroupedNavigationRow({
              title: "模型网关",
              symbol: "layers",
              isDark: this.isDark(),
              onPress: () => this.onNavigate(MainDestination.providers("providers")),
            })
            GroupedDivider({ isDark: this.isDark() })
            GroupedNavigationRow({
              title: "云端服务",
              symbol: "cloud",
              isDark: this.isDark(),
              onPress: () => this.onNavigate(MainDestination.drive("/")),
            })
            GroupedDivider({ isDark: this.isDark() })
            GroupedNavigationRow({
              title: "授权应用",
              symbol: "key",
              isDark: this.isDark(),
              onPress: () => this.onNavigate(MainDestination.providers("providers")),
            })
            GroupedDivider({ isDark: this.isDark() })
            GroupedNavigationRow({
              title: "同步加密（PIN）",
              symbol: "lock",
              isDark: this.isDark(),
              onPress: () => this.onNavigate(MainDestination.providers("syncPin")),
            })
          }

          // Group 2: 此应用
          GroupedSection({ header: "此应用", isDark: this.isDark() }) {
            GroupedNavigationRow({
              title: "通用",
              symbol: "sliders.horizontal",
              isDark: this.isDark(),
              onPress: () => this.push("general"),
            })
            GroupedDivider({ isDark: this.isDark() })
            GroupedNavigationRow({
              title: "通知",
              symbol: "bell",
              value: this.notificationsEnabled ? "已开启" : "已关闭",
              isDark: this.isDark(),
              onPress: () => this.push("notifications"),
            })
            GroupedDivider({ isDark: this.isDark() })
            GroupedNavigationRow({
              title: "高级",
              symbol: "wrench",
              value:
                AppStore.getInstance().trustedDevices().length > 0
                  ? AppStore.getInstance().trustedDevices().length.toString() + " 台已批准"
                  : "",
              isDark: this.isDark(),
              onPress: () => this.push("encryption"),
            })
            GroupedDivider({ isDark: this.isDark() })
            GroupedNavigationRow({
              title: "帮助中心",
              symbol: "checkmark.circle.badge.questionmark",
              trailingSymbol: "arrow.up.right",
              isDark: this.isDark(),
              onPress: () => {
                AppStore.getInstance().openExternalUrl(HELP_CENTER_URL);
              },
            })
            GroupedDivider({ isDark: this.isDark() })
            GroupedNavigationRow({
              title: "关于",
              symbol: "info.circle",
              value: "3.0.0-harmony",
              isDark: this.isDark(),
              onPress: () => this.push("about"),
            })
          }

          Text("Agents Anywhere · 3.0.0-harmony")
            .fontSize(13)
            .fontColor(AppTheme.tertiaryText(this.isDark()))
            .width("100%")
            .textAlign(TextAlign.Center)
            .padding({ top: 10, bottom: 24 })
        }
        .width("100%")
        .padding({ left: 16, right: 16, top: 6, bottom: 24 })
      }
      .align(Alignment.TopStart)
      .layoutWeight(1)
      .scrollBar(BarState.Off)
      .edgeEffect(EdgeEffect.Spring)
    }
    .width("100%")
    .height("100%")
    .backgroundColor(AppTheme.groupedCanvas(this.isDark()))
  }

  @Builder
  private buildAccountDest() {
    NavDestination() {
      Column() {
        SheetHeader({
          title: "账号",
          showBack: true,
          isDark: this.isDark(),
          onBack: () => {
            this.navStack.pop();
          },
          onClose: () => this.onDismiss(),
        })

        Scroll() {
          Column({ space: 18 }) {
            GroupedSection({ isDark: this.isDark() }) {
              GroupedNavigationRow({
                title: "显示名称",
                symbol: "person",
                value: AppStore.getInstance().user?.label ?? "-",
                trailingSymbol: "",
                isDark: this.isDark(),
              })
              GroupedDivider({ isDark: this.isDark() })
              GroupedNavigationRow({
                title: "邮箱",
                symbol: "envelope",
                value: AppStore.getInstance().user?.email ?? "-",
                trailingSymbol: "",
                isDark: this.isDark(),
              })
              GroupedDivider({ isDark: this.isDark() })
              GroupedNavigationRow({
                title: "服务器",
                symbol: "server.rack",
                value: AppStore.getInstance().serverUrl,
                trailingSymbol: "",
                isDark: this.isDark(),
              })
            }

            GroupedSection({ isDark: this.isDark() }) {
              Row({ space: 10 }) {
                AppSymbol({
                  name: "rectangle.portrait.and.arrow.forward",
                  iconSize: 18,
                  iconColor: AppTheme.danger(this.isDark()),
                })
                Text(this.signingOut ? "正在退出…" : "退出登录")
                  .fontSize(16)
                  .fontWeight(FontWeight.Medium)
                  .fontColor(AppTheme.danger(this.isDark()))
              }
              .width("100%")
              .height(50)
              .justifyContent(FlexAlign.Center)
              .alignItems(VerticalAlign.Center)
              .onClick(() => {
                if (this.signingOut) {
                  return;
                }
                this.signingOut = true;
                AppStore.getInstance().signOut().finally(() => {
                  this.signingOut = false;
                  this.onDismiss();
                });
              })
            }
          }
          .width("100%")
          .padding({ left: 16, right: 16, top: 8, bottom: 32 })
        }
        .align(Alignment.TopStart)
        .layoutWeight(1)
        .scrollBar(BarState.Off)
        .edgeEffect(EdgeEffect.Spring)
      }
      .width("100%")
      .height("100%")
      .backgroundColor(AppTheme.groupedCanvas(this.isDark()))
    }
    .hideTitleBar(true)
    .backgroundColor(AppTheme.groupedCanvas(this.isDark()))
  }

  @Builder
  private buildGeneralDest() {
    NavDestination() {
      Column() {
        SheetHeader({
          title: "通用",
          showBack: true,
          isDark: this.isDark(),
          onBack: () => {
            this.navStack.pop();
          },
          onClose: () => this.onDismiss(),
        })

        Scroll() {
          Column({ space: 14 }) {
            GroupedSection({ header: "显示与语言", isDark: this.isDark() }) {
              GroupedNavigationRow({
                title: "外观",
                symbol: "circle.lefthalf.filled",
                value: this.appearanceLabel(AppStore.getInstance().appearance),
                isDark: this.isDark(),
                onPress: () => this.push("appearance"),
              })
              GroupedDivider({ isDark: this.isDark() })
              GroupedNavigationRow({
                title: "界面语言",
                symbol: "globe",
                value: this.localeLabel(AppStore.getInstance().locale),
                isDark: this.isDark(),
                onPress: () => this.push("language"),
              })
            }

            GroupedSection({ header: "交互体验", isDark: this.isDark() }) {
              GroupedToggleRow({
                title: "触感反馈",
                symbol: "bolt",
                checked: this.hapticsEnabled,
                isDark: this.isDark(),
                onToggle: (v: boolean) => {
                  this.hapticsEnabled = v;
                },
              })
              GroupedDivider({ isDark: this.isDark() })
              GroupedToggleRow({
                title: "外接键盘回车发送",
                symbol: "bubble.left",
                checked: this.sendOnEnter,
                isDark: this.isDark(),
                onToggle: (v: boolean) => {
                  this.sendOnEnter = v;
                },
              })
            }

            GroupedSection({
              header: "默认推理强度",
              footer: "新建对话时默认使用的模型思考档位，可在对话面板中随时调整。",
              isDark: this.isDark(),
            }) {
              Column({ space: 12 }) {
                Row() {
                  Text("思考深度")
                    .fontSize(15)
                    .fontColor(AppTheme.primaryText(this.isDark()))
                  Blank()
                  Text(this.effortLabels[this.defaultEffortIndex])
                    .fontSize(14)
                    .fontWeight(FontWeight.Medium)
                    .fontColor(AppTheme.secondaryText(this.isDark()))
                }
                .width("100%")

                PillStopSlider({
                  stopCount: this.effortLabels.length,
                  selectedIndex: this.defaultEffortIndex,
                  leadingLabel: "快速",
                  trailingLabel: "深度",
                  isDark: this.isDark(),
                  onScrubIndex: (idx: number) => {
                    this.defaultEffortIndex = idx;
                  },
                  onCommitIndex: (idx: number) => {
                    this.defaultEffortIndex = idx;
                  },
                })
              }
              .width("100%")
              .padding(16)
            }
          }
          .width("100%")
          .padding({ left: 16, right: 16, top: 6, bottom: 32 })
        }
        .align(Alignment.TopStart)
        .layoutWeight(1)
        .scrollBar(BarState.Off)
        .edgeEffect(EdgeEffect.Spring)
      }
      .width("100%")
      .height("100%")
      .backgroundColor(AppTheme.groupedCanvas(this.isDark()))
    }
    .hideTitleBar(true)
    .backgroundColor(AppTheme.groupedCanvas(this.isDark()))
  }

  @Builder
  private buildAppearanceDest() {
    NavDestination() {
      Column() {
        SheetHeader({
          title: "外观",
          showBack: true,
          isDark: this.isDark(),
          onBack: () => {
            this.navStack.pop();
          },
          onClose: () => this.onDismiss(),
        })

        Scroll() {
          Column({ space: 14 }) {
            GroupedSection({ header: "主题", isDark: this.isDark() }) {
              ForEach(
                ["system", "light", "dark"] as Array<AppearanceMode>,
                (mode: AppearanceMode, idx: number) => {
                  Column() {
                    if (idx > 0) {
                      GroupedDivider({ isDark: this.isDark() })
                    }
                    Row({ space: 12 }) {
                      Column() {
                        AppSymbol({
                          name: mode === "light" ? "sun.max" : (mode === "dark" ? "moon" : "circle.lefthalf.filled"),
                          iconSize: 18,
                          iconColor: AppTheme.mutedForeground(this.isDark()),
                        })
                      }
                      .width(22)
                      .alignItems(HorizontalAlign.Center)

                      Text(this.appearanceLabel(mode))
                        .fontSize(16)
                        .fontColor(AppTheme.primaryText(this.isDark()))
                        .layoutWeight(1)

                      if (AppStore.getInstance().appearance === mode) {
                        AppSymbol({
                          name: "checkmark",
                          iconSize: 18,
                          iconColor: AppTheme.primaryText(this.isDark()),
                        })
                      }
                    }
                    .width("100%")
                    .height(50)
                    .padding({ left: 16, right: 16 })
                    .alignItems(VerticalAlign.Center)
                    .onClick(() => {
                      AppStore.getInstance().setAppearance(mode);
                    })
                  }
                },
                (mode: AppearanceMode) => mode,
              )
            }

            GroupedSection({
              header: "材质效果",
              footer:
                "开启后使用自定义液态玻璃与柔和边缘效果，可能会略有发热或卡顿。关闭后使用系统原生的沉浸光感效果。",
              isDark: this.isDark(),
            }) {
              GroupedToggleRow({
                title: "液态玻璃",
                symbol: "sparkles",
                checked: this.customLiquidGlass,
                isDark: this.isDark(),
                onToggle: (v: boolean) => {
                  AppStore.getInstance().setCustomLiquidGlass(v);
                },
              })
            }
          }
          .width("100%")
          .padding({ left: 16, right: 16, top: 8, bottom: 32 })
        }
        .align(Alignment.TopStart)
        .layoutWeight(1)
        .scrollBar(BarState.Off)
        .edgeEffect(EdgeEffect.Spring)
      }
      .width("100%")
      .height("100%")
      .backgroundColor(AppTheme.groupedCanvas(this.isDark()))
    }
    .hideTitleBar(true)
    .backgroundColor(AppTheme.groupedCanvas(this.isDark()))
  }

  @Builder
  private buildLanguageDest() {
    NavDestination() {
      Column() {
        SheetHeader({
          title: "界面语言",
          showBack: true,
          isDark: this.isDark(),
          onBack: () => {
            this.navStack.pop();
          },
          onClose: () => this.onDismiss(),
        })

        Scroll() {
          Column() {
            GroupedSection({ isDark: this.isDark() }) {
              ForEach(
                ["zh-CN", "en"],
                (loc: string, idx: number) => {
                  Column() {
                    if (idx > 0) {
                      GroupedDivider({ indentVp: 16, isDark: this.isDark() })
                    }
                    Row() {
                      Text(this.localeLabel(loc))
                        .fontSize(16)
                        .fontColor(AppTheme.primaryText(this.isDark()))
                        .layoutWeight(1)
                      if (AppStore.getInstance().locale === loc) {
                        AppSymbol({
                          name: "checkmark",
                          iconSize: 18,
                          iconColor: AppTheme.primaryText(this.isDark()),
                        })
                      }
                    }
                    .width("100%")
                    .height(50)
                    .padding({ left: 16, right: 16 })
                    .alignItems(VerticalAlign.Center)
                    .onClick(() => {
                      AppStore.getInstance().setLocale(loc);
                    })
                  }
                },
                (loc: string) => loc,
              )
            }
          }
          .width("100%")
          .padding({ left: 16, right: 16, top: 8, bottom: 32 })
        }
        .align(Alignment.TopStart)
        .layoutWeight(1)
        .scrollBar(BarState.Off)
        .edgeEffect(EdgeEffect.Spring)
      }
      .width("100%")
      .height("100%")
      .backgroundColor(AppTheme.groupedCanvas(this.isDark()))
    }
    .hideTitleBar(true)
    .backgroundColor(AppTheme.groupedCanvas(this.isDark()))
  }

  @Builder
  private buildEncryptionDest() {
    NavDestination() {
      Column() {
        SheetHeader({
          title: "高级",
          showBack: true,
          isDark: this.isDark(),
          onBack: () => {
            this.navStack.pop();
          },
          onClose: () => this.onDismiss(),
        })

        Scroll() {
          Column() {
            GroupedSection({ header: "已配对的端到端加密设备", isDark: this.isDark() }) {
              Column({ space: 10 }) {
                if (AppStore.getInstance().trustedDevices().length === 0) {
                  Text("尚未配对端到端加密设备。配对后，设备的 X25519 公钥指纹会固定保存在本机受保护存储中。")
                    .fontSize(14)
                    .lineHeight(20)
                    .fontColor(AppTheme.secondaryText(this.isDark()))
                    .width("100%")
                } else {
                  ForEach(
                    AppStore.getInstance().trustedDevices(),
                    (rec: PinnedDeviceRecord) => {
                      Row({ space: 10 }) {
                        AppSymbol({
                          name: "checkmark.shield",
                          iconSize: 18,
                          iconColor: AppTheme.STATUS_POSITIVE,
                        })
                        Column({ space: 2 }) {
                          Text(AppStore.getInstance().deviceById(rec.deviceId)?.name ?? rec.deviceId)
                            .fontSize(15)
                            .fontWeight(FontWeight.Medium)
                            .fontColor(AppTheme.primaryText(this.isDark()))
                          Text(rec.devicePub.slice(0, 22) + "…")
                            .fontSize(12)
                            .fontColor(AppTheme.tertiaryText(this.isDark()))
                        }
                        .layoutWeight(1)
                        .alignItems(HorizontalAlign.Start)

                        Button("取消配对", { type: ButtonType.Capsule })
                          .height(32)
                          .fontSize(13)
                          .backgroundColor(AppTheme.secondaryFill(this.isDark()))
                          .fontColor(AppTheme.danger(this.isDark()))
                          .onClick(() => {
                            AppStore.getInstance().unpairDevice(rec.deviceId);
                          })
                      }
                      .width("100%")
                      .alignItems(VerticalAlign.Center)
                    },
                    (rec: PinnedDeviceRecord) => rec.deviceId,
                  )
                }
              }
              .width("100%")
              .padding(16)
            }
          }
          .width("100%")
          .padding({ left: 16, right: 16, top: 6, bottom: 32 })
        }
        .align(Alignment.TopStart)
        .layoutWeight(1)
        .scrollBar(BarState.Off)
        .edgeEffect(EdgeEffect.Spring)
      }
      .width("100%")
      .height("100%")
      .backgroundColor(AppTheme.groupedCanvas(this.isDark()))
    }
    .hideTitleBar(true)
    .backgroundColor(AppTheme.groupedCanvas(this.isDark()))
  }

  @Builder
  private buildAboutDest() {
    NavDestination() {
      Column() {
        SheetHeader({
          title: "关于",
          showBack: true,
          isDark: this.isDark(),
          onBack: () => {
            this.navStack.pop();
          },
          onClose: () => this.onDismiss(),
        })

        Scroll() {
          Column() {
            GroupedSection({ isDark: this.isDark() }) {
              GroupedNavigationRow({
                title: "版本号",
                symbol: "info.circle",
                value: "3.0.0-harmony",
                trailingSymbol: "",
                isDark: this.isDark(),
              })
              GroupedDivider({ isDark: this.isDark() })
              GroupedNavigationRow({
                title: "隐私政策",
                symbol: "shield",
                isDark: this.isDark(),
                onPress: () => this.push("privacy"),
              })
              GroupedDivider({ isDark: this.isDark() })
              GroupedNavigationRow({
                title: "开源仓库",
                symbol: "arrow.up.right.square",
                value: "GitHub",
                trailingSymbol: "arrow.up.right",
                isDark: this.isDark(),
                onPress: () => {
                  AppStore.getInstance().openExternalUrl("https://github.com/anywhere-labs/Agents-Anywhere");
                },
              })
            }
          }
          .width("100%")
          .padding({ left: 16, right: 16, top: 8, bottom: 32 })
        }
        .align(Alignment.TopStart)
        .layoutWeight(1)
        .scrollBar(BarState.Off)
        .edgeEffect(EdgeEffect.Spring)
      }
      .width("100%")
      .height("100%")
      .backgroundColor(AppTheme.groupedCanvas(this.isDark()))
    }
    .hideTitleBar(true)
    .backgroundColor(AppTheme.groupedCanvas(this.isDark()))
  }

  @Builder
  private buildPrivacyDest() {
    NavDestination() {
      Column() {
        SheetHeader({
          title: "隐私政策",
          showBack: true,
          isDark: this.isDark(),
          onBack: () => {
            this.navStack.pop();
          },
          onClose: () => this.onDismiss(),
        })

        Scroll() {
          Column() {
            GroupedSection({ isDark: this.isDark() }) {
              Text("本政策说明 Agents Anywhere 的 HarmonyOS 客户端如何处理信息。登录令牌、本机 X25519 身份密钥与已配对设备信任记录仅保存在本机受保护存储中，绝不暴露给内嵌网页。")
                .fontSize(15)
                .lineHeight(22)
                .fontColor(AppTheme.primaryText(this.isDark()))
                .width("100%")
                .padding(16)
            }
          }
          .width("100%")
          .padding({ left: 16, right: 16, top: 8, bottom: 32 })
        }
        .align(Alignment.TopStart)
        .layoutWeight(1)
        .scrollBar(BarState.Off)
        .edgeEffect(EdgeEffect.Spring)
      }
      .width("100%")
      .height("100%")
      .backgroundColor(AppTheme.groupedCanvas(this.isDark()))
    }
    .hideTitleBar(true)
    .backgroundColor(AppTheme.groupedCanvas(this.isDark()))
  }

  @Builder
  private buildNotificationsDest() {
    NavDestination() {
      Column() {
        SheetHeader({
          title: "通知",
          showBack: true,
          isDark: this.isDark(),
          onBack: () => {
            this.navStack.pop();
          },
          onClose: () => this.onDismiss(),
        })

        Scroll() {
          Column({ space: 14 }) {
              GroupedSection({
                footer: "当对话执行完毕、出错或需要你批准操作时，在应用退到后台后发送系统提醒；端到端加密设备只提示有新动态。",
                isDark: this.isDark(),
              }) {
                GroupedToggleRow({
                  title: "启用通知",
                  symbol: "bell",
                  checked: this.notificationsEnabled,
                  isDark: this.isDark(),
                  onToggle: (v: boolean) => {
                    this.notificationsEnabled = v;
                    AppStore.getInstance().setNotificationsEnabled(v).then(() => {
                      this.notificationsEnabled = AppStore.getInstance().notificationsEnabled;
                    });
                  },
                })
              }
          }
          .width("100%")
          .padding({ left: 16, right: 16, top: 8, bottom: 32 })
        }
        .align(Alignment.TopStart)
        .layoutWeight(1)
        .scrollBar(BarState.Off)
        .edgeEffect(EdgeEffect.Spring)
      }
      .width("100%")
      .height("100%")
      .backgroundColor(AppTheme.groupedCanvas(this.isDark()))
    }
    .hideTitleBar(true)
    .backgroundColor(AppTheme.groupedCanvas(this.isDark()))
  }

  @Builder
  private buildNavDestination(name: string) {
    if (name === "account") {
      this.buildAccountDest()
    } else if (name === "general") {
      this.buildGeneralDest()
    } else if (name === "notifications") {
      this.buildNotificationsDest()
    } else if (name === "appearance") {
      this.buildAppearanceDest()
    } else if (name === "language") {
      this.buildLanguageDest()
    } else if (name === "encryption") {
      this.buildEncryptionDest()
    } else if (name === "about") {
      this.buildAboutDest()
    } else {
      this.buildPrivacyDest()
    }
  }

  build() {
    Navigation(this.navStack) {
      this.buildRootPage()
    }
    .hideTitleBar(true)
    .hideToolBar(true)
    .mode(NavigationMode.Stack)
    .navDestination(this.buildNavDestination)
    .width("100%")
    .height("100%")
    .backgroundColor(AppTheme.groupedCanvas(this.isDark()))
  }
}

/**
 * 1:1 `.insetGrouped` + native `Navigation(NavPathStack)` port of
 * `ios-v3/AgentsAnywhere/Views/DeviceSettingsSheet.swift`:
 * - Root: Device-name section header listing `通用`, `本地直连`, `远程与加密`, `外部控制`, `分享`, `已隐藏`
 * - Pushed subpages:
 *   - `general`: Device rename, 16-color semantic swatch grid, save, and remove device
 *   - `encryption`: Standard vs E2EE status + 8-char SAS pairing / unpair
 *   - `lan` / `permissions` / `sharing` / `hidden`: Native `.insetGrouped` status & controls
 */
@Component
export struct DeviceSettingsSheet {
  device: ListDevicesResponseDeviceRecord | null = null;
  @Prop isDark: boolean = false;
  onStartPairing: (device: ListDevicesResponseDeviceRecord) => void = () => {};
  onDismiss: () => void = () => {};

  private readonly navStack: NavPathStack = new NavPathStack();
  @State private nameInput: string = "";
  @State private selectedColor: string = "";
  @State private saving: boolean = false;
  @State private errorMsg: string = "";

  aboutToAppear(): void {
    if (this.device !== null) {
      this.nameInput = AppStore.getInstance().deviceDisplayName(this.device);
      this.selectedColor = this.device.color ?? "";
    }
  }

  private isEncrypted(): boolean {
    return this.device !== null && this.device.modeHint === "encrypted";
  }

  private isPaired(): boolean {
    return this.device !== null && AppStore.getInstance().isDevicePaired(this.device.id);
  }

  private encryptionStatusLabel(): string {
    if (!this.isEncrypted()) {
      return "标准保护";
    }
    return this.isPaired() ? "端到端加密" : "待配对";
  }

  private async saveChanges(): Promise<void> {
    const target: ListDevicesResponseDeviceRecord | null = this.device;
    if (target === null) {
      return;
    }
    const trimmed: string = this.nameInput.trim();
    if (trimmed.length === 0) {
      this.errorMsg = "设备名称不能为空";
      return;
    }
    if (AppStore.getInstance().isPreviewMode()) {
      AppStore.getInstance().showToast("预览模式：已保存修改");
      this.navStack.pop();
      return;
    }
    this.saving = true;
    this.errorMsg = "";
    try {
      if (trimmed !== target.name) {
        await AppStore.getInstance().renameDevice(target.id, trimmed);
      }
      const nextColor: string | null = this.selectedColor.length > 0 ? this.selectedColor : null;
      if (nextColor !== (target.color ?? null)) {
        await AppStore.getInstance().setDeviceColor(target.id, nextColor);
      }
      AppStore.getInstance().showToast("已保存设备设置");
      this.navStack.pop();
    } catch (err) {
      this.errorMsg = err instanceof Error ? err.message : String(err);
    } finally {
      this.saving = false;
    }
  }

  @Builder
  private buildRootPage() {
    Column() {
      SheetHeader({
        title: "设备设置",
        largeTitle: true,
        isDark: this.isDark,
        onClose: () => this.onDismiss(),
      })

      Scroll() {
        Column({ space: 14 }) {
          // Exact 1:1 `DeviceSettingsSheet.swift` root: no redundant summary card on top —
          // directly opens to the `.insetGrouped` section headed by `device.name`.
          GroupedSection({ header: this.device !== null ? AppStore.getInstance().deviceDisplayName(this.device) : "设备配置", isDark: this.isDark }) {
            GroupedNavigationRow({
              title: "通用",
              symbol: "sliders.horizontal",
              isDark: this.isDark,
              onPress: () => {
                this.navStack.pushPath({ name: "general" });
              },
            })
            GroupedDivider({ isDark: this.isDark })
            GroupedNavigationRow({
              title: "本地直连",
              symbol: "wifi",
              isDark: this.isDark,
              onPress: () => {
                this.navStack.pushPath({ name: "lan" });
              },
            })
            GroupedDivider({ isDark: this.isDark })
            GroupedNavigationRow({
              title: "远程与加密",
              symbol: this.isEncrypted() ? "lock" : "checkmark.shield",
              value: this.encryptionStatusLabel(),
              isDark: this.isDark,
              onPress: () => {
                this.navStack.pushPath({ name: "encryption" });
              },
            })
            if (!this.isEncrypted()) {
              GroupedDivider({ isDark: this.isDark })
              GroupedNavigationRow({
                title: "外部控制",
                symbol: "bolt",
                isDark: this.isDark,
                onPress: () => {
                  this.navStack.pushPath({ name: "permissions" });
                },
              })
            }
            GroupedDivider({ isDark: this.isDark })
            GroupedNavigationRow({
              title: "分享",
              symbol: "users",
              isDark: this.isDark,
              onPress: () => {
                this.navStack.pushPath({ name: "sharing" });
              },
            })
            GroupedDivider({ isDark: this.isDark })
            GroupedNavigationRow({
              title: "已隐藏",
              symbol: "eye.slash",
              isDark: this.isDark,
              onPress: () => {
                this.navStack.pushPath({ name: "hidden" });
              },
            })
          }

          if (this.isEncrypted() && !this.isPaired() && this.device !== null && this.device.presence === "online") {
            GroupedSection({ isDark: this.isDark }) {
              Column({ space: 12 }) {
                Text("此设备已开启端到端加密，核对 8 位安全码后可在此应用建立加密连接。")
                  .fontSize(14)
                  .lineHeight(20)
                  .fontColor(AppTheme.secondaryText(this.isDark))
                  .width("100%")
                AppGlassButton({
                  title: "核对 8 位安全码配对",
                  iconSymbol: "checkmark.shield",
                  prominent: true,
                  compact: true,
                  isDark: this.isDark,
                  onPress: () => {
                    const target: ListDevicesResponseDeviceRecord | null = this.device;
                    this.onDismiss();
                    if (target !== null) {
                      this.onStartPairing(target);
                    }
                  },
                })
              }
              .width("100%")
              .padding(16)
            }
          }
        }
        .width("100%")
        .padding({ left: 16, right: 16, top: 6, bottom: 32 })
      }
      .align(Alignment.TopStart)
      .layoutWeight(1)
      .scrollBar(BarState.Off)
      .edgeEffect(EdgeEffect.Spring)
    }
    .width("100%")
    .height("100%")
    .backgroundColor(AppTheme.groupedCanvas(this.isDark))
  }

  @Builder
  private buildGeneralDest() {
    NavDestination() {
      Column() {
        SheetHeader({
          title: "通用",
          showBack: true,
          isDark: this.isDark,
          onBack: () => {
            this.navStack.pop();
          },
          onClose: () => this.onDismiss(),
        })

        Scroll() {
          Column({ space: 16 }) {
            GroupedSection({ header: "设备名称", isDark: this.isDark }) {
              Column() {
                UnderlinedTextField({
                  label: "显示名称",
                  placeholder: "输入设备显示名",
                  value: $nameInput,
                  isDark: this.isDark,
                })
              }
              .width("100%")
              .padding(16)
            }

            GroupedSection({ header: "标识颜色", isDark: this.isDark }) {
              Flex({ wrap: FlexWrap.Wrap }) {
                ForEach(
                  DevicePalette.ALL,
                  (swatch: DeviceSwatch) => {
                    Stack({ alignContent: Alignment.Center }) {
                      Row()
                        .width(30)
                        .height(30)
                        .borderRadius(15)
                        .backgroundColor(swatch.color(this.isDark))
                      if (this.selectedColor === swatch.id) {
                        Row()
                          .width(36)
                          .height(36)
                          .borderRadius(18)
                          .backgroundColor(Color.Transparent)
                          .border({ width: 2, color: AppTheme.primaryText(this.isDark) })
                      }
                    }
                    .width(40)
                    .height(40)
                    .margin(3)
                    .onClick(() => {
                      this.selectedColor = swatch.id;
                    })
                  },
                  (swatch: DeviceSwatch) => swatch.id,
                )
              }
              .width("100%")
              .padding(14)
            }

            if (this.errorMsg.length > 0) {
              Text(this.errorMsg)
                .fontSize(13)
                .fontColor(AppTheme.danger(this.isDark))
                .width("100%")
                .padding({ left: 8, right: 8 })
            }

            AppGlassButton({
              title: "保存修改",
              prominent: true,
              loading: this.saving,
              isDark: this.isDark,
              onPress: () => {
                this.saveChanges();
              },
            })

            GroupedSection({ isDark: this.isDark }) {
              Row({ space: 8 }) {
                AppSymbol({
                  name: "trash",
                  iconSize: 17,
                  iconColor: AppTheme.danger(this.isDark),
                })
                Text("移除设备")
                  .fontSize(16)
                  .fontWeight(FontWeight.Medium)
                  .fontColor(AppTheme.danger(this.isDark))
              }
              .width("100%")
              .height(50)
              .justifyContent(FlexAlign.Center)
              .alignItems(VerticalAlign.Center)
              .onClick(() => {
                if (this.device === null) {
                  return;
                }
                if (AppStore.getInstance().isPreviewMode()) {
                  AppStore.getInstance().showToast("预览模式：不会移除演示设备");
                  return;
                }
                AppStore.getInstance().deleteDevice(this.device.id).then(() => {
                  AppStore.getInstance().showToast("已移除设备");
                  this.onDismiss();
                }).catch((err: Error) => {
                  this.errorMsg = err.message;
                });
              })
            }
          }
          .width("100%")
          .padding({ left: 16, right: 16, top: 6, bottom: 32 })
        }
        .align(Alignment.TopStart)
        .layoutWeight(1)
        .scrollBar(BarState.Off)
        .edgeEffect(EdgeEffect.Spring)
      }
      .width("100%")
      .height("100%")
      .backgroundColor(AppTheme.groupedCanvas(this.isDark))
    }
    .hideTitleBar(true)
    .backgroundColor(AppTheme.groupedCanvas(this.isDark))
  }

  @Builder
  private buildEncryptionDest() {
    NavDestination() {
      Column() {
        SheetHeader({
          title: "远程与加密",
          showBack: true,
          isDark: this.isDark,
          onBack: () => {
            this.navStack.pop();
          },
          onClose: () => this.onDismiss(),
        })

        Scroll() {
          Column({ space: 16 }) {
            GroupedSection({ header: "当前保护级别", isDark: this.isDark }) {
              Column({ space: 8 }) {
                Text(this.encryptionStatusLabel())
                  .fontSize(17)
                  .fontWeight(600)
                  .fontColor(AppTheme.primaryText(this.isDark))
                Text(
                  this.isEncrypted()
                    ? "与这台设备的消息和文件全程通过 Noise_IK 端到端加密传输，服务器无法读取内容。"
                    : "使用标准保护连接，对话与项目可在所有已登录设备之间自动同步。",
                )
                  .fontSize(14)
                  .lineHeight(20)
                  .fontColor(AppTheme.secondaryText(this.isDark))
              }
              .width("100%")
              .padding(16)
              .alignItems(HorizontalAlign.Start)
            }

            if (this.device !== null && this.isEncrypted()) {
              if (this.isPaired()) {
                AppGlassButton({
                  title: "取消端到端配对",
                  destructive: true,
                  isDark: this.isDark,
                  onPress: () => {
                    if (this.device !== null) {
                      AppStore.getInstance().unpairDevice(this.device.id);
                    }
                    this.onDismiss();
                  },
                })
              } else if (this.device.presence === "online") {
                AppGlassButton({
                  title: "核对 8 位安全码配对",
                  iconSymbol: "checkmark.shield",
                  prominent: true,
                  isDark: this.isDark,
                  onPress: () => {
                    const target: ListDevicesResponseDeviceRecord | null = this.device;
                    this.onDismiss();
                    if (target !== null) {
                      this.onStartPairing(target);
                    }
                  },
                })
              }
            }
          }
          .width("100%")
          .padding({ left: 16, right: 16, top: 6, bottom: 32 })
        }
        .align(Alignment.TopStart)
        .layoutWeight(1)
        .scrollBar(BarState.Off)
        .edgeEffect(EdgeEffect.Spring)
      }
      .width("100%")
      .height("100%")
      .backgroundColor(AppTheme.groupedCanvas(this.isDark))
    }
    .hideTitleBar(true)
    .backgroundColor(AppTheme.groupedCanvas(this.isDark))
  }

  @Builder
  private buildSimpleSectionDest(title: string, desc: string) {
    NavDestination() {
      Column() {
        SheetHeader({
          title: title,
          showBack: true,
          isDark: this.isDark,
          onBack: () => {
            this.navStack.pop();
          },
          onClose: () => this.onDismiss(),
        })

        Scroll() {
          Column() {
            GroupedSection({ isDark: this.isDark }) {
              Text(desc)
                .fontSize(14)
                .lineHeight(21)
                .fontColor(AppTheme.secondaryText(this.isDark))
                .width("100%")
                .padding(16)
            }
          }
          .width("100%")
          .padding({ left: 16, right: 16, top: 6, bottom: 32 })
        }
        .align(Alignment.TopStart)
        .layoutWeight(1)
        .scrollBar(BarState.Off)
        .edgeEffect(EdgeEffect.Spring)
      }
      .width("100%")
      .height("100%")
      .backgroundColor(AppTheme.groupedCanvas(this.isDark))
    }
    .hideTitleBar(true)
    .backgroundColor(AppTheme.groupedCanvas(this.isDark))
  }

  @Builder
  private buildDest(name: string) {
    if (name === "general") {
      this.buildGeneralDest()
    } else if (name === "encryption") {
      this.buildEncryptionDest()
    } else if (name === "lan") {
      this.buildSimpleSectionDest(
        "本地直连",
        "在同一 Wi-Fi 或 Tailscale 内网下，开启本地直连后可绕过云端中继直接访问这台设备。请在电脑桌面端「设备设置 › 本地直连」中管理端口与二维码。",
      )
    } else if (name === "permissions") {
      this.buildSimpleSectionDest(
        "外部控制",
        "管理允许通过 Orches CLI 或外部 MCP 工具远程调度此设备的权限策略。连接在线设备后将自动加载当前策略。",
      )
    } else if (name === "sharing") {
      this.buildSimpleSectionDest(
        "分享",
        "你可以生成一次性邀请链接将此设备共享给协作者，并随时回收访问权限。",
      )
    } else {
      this.buildSimpleSectionDest(
        "已隐藏",
        "此设备上当前没有已隐藏的项目或对话。",
      )
    }
  }

  build() {
    Navigation(this.navStack) {
      this.buildRootPage()
    }
    .hideTitleBar(true)
    .hideToolBar(true)
    .mode(NavigationMode.Stack)
    .navDestination(this.buildDest)
    .width("100%")
    .height("100%")
    .backgroundColor(AppTheme.groupedCanvas(this.isDark))
  }
}
