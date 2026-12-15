import React from "react";
import { Controller } from "react-hook-form";
import type { Control, UseFormSetValue } from "react-hook-form";

import {
  Divider,
  Form,
  Input,
  Select,
  SelectItem,
  Slider,
  Switch,
  Tab,
  Tabs,
} from "@heroui/react";
import {
  RiComputerLine,
  RiFileListLine,
  RiLayoutGridFill,
  RiListView,
  RiMoonLine,
  RiSunLine,
} from "@remixicon/react";

import { API_BASE } from "../../common/gateway-base";

import ColorSettings from "./color-settings";
import ImportExport from "./export-import";

/** FFmpeg 生效状态：显示服务端实际解析到的二进制路径/版本/来源（v1.0.7） */
const FfmpegStatus = () => {
  const [status, setStatus] = React.useState<{
    ok: boolean;
    path?: string;
    source?: string;
    version?: string;
    error?: string;
  } | null>(null);
  const [checking, setChecking] = React.useState(false);

  const refresh = React.useCallback(async () => {
    setChecking(true);
    try {
      const res = await fetch(`${API_BASE}/api/system/ffmpeg`);
      setStatus(await res.json());
    } catch {
      setStatus({ ok: false, error: "无法连接服务端" });
    } finally {
      setChecking(false);
    }
  }, []);

  React.useEffect(() => {
    void refresh();
  }, [refresh]);

  return (
    <div className="flex w-full items-center justify-between">
      <div className="mr-6 space-y-1">
        <div className="text-sm">
          {checking && <span className="text-zinc-500">检测中…</span>}
          {!checking && status?.ok && (
            <span className="text-green-600">
              ✓ 已就绪 {status.version ? `v${status.version}` : ""}
            </span>
          )}
          {!checking && status && !status.ok && <span className="text-red-500">✗ {status.error}</span>}
        </div>
        {status?.ok && (
          <div className="text-xs text-zinc-500">
            来源：{status.source} · 路径：{status.path}
          </div>
        )}
      </div>
      <button
        type="button"
        className="shrink-0 rounded-small border border-zinc-300 px-3 py-1 text-sm text-zinc-600 hover:bg-zinc-100"
        onClick={() => void refresh()}
      >
        重新检测
      </button>
    </div>
  );
};

type SystemSettingsTabProps = {
  appVersion: string;
  audioQuality: AudioQuality;
  control: Control<AppSettings>;
  isUpdateAvailable: boolean;
  latestVersion?: string;
  setValue: UseFormSetValue<AppSettings>;
};

export const SystemSettingsTab = ({
  appVersion,
  audioQuality,
  control,
  isUpdateAvailable,
  latestVersion,
  setValue,
}: SystemSettingsTabProps) => {
  return (
    <Form className="space-y-6">
      <h2>外观</h2>
      {/* 显示模式 */}
      <div className="flex w-full items-center justify-between">
        <div className="mr-6 space-y-1">
          <div className="text-medium font-medium">数据显示样式</div>
          <div className="text-sm text-zinc-500">选择媒体内容的显示样式</div>
        </div>
        <Controller
          control={control}
          name="displayMode"
          render={({ field }) => (
            <Tabs
              aria-label="数据展示"
              classNames={{
                cursor: "rounded-medium",
              }}
              selectedKey={field.value}
              onSelectionChange={key => field.onChange(key)}
            >
              <Tab
                key="list"
                title={
                  <div className="flex items-center space-x-2">
                    <RiListView size={18} />
                    <span>列表</span>
                  </div>
                }
              />
              <Tab
                key="card"
                title={
                  <div className="flex items-center space-x-2">
                    <RiLayoutGridFill size={18} />
                    <span>网格</span>
                  </div>
                }
              />
              <Tab
                key="compact"
                title={
                  <div className="flex items-center space-x-2">
                    <RiFileListLine size={18} />
                    <span>紧凑</span>
                  </div>
                }
              />
            </Tabs>
          )}
        />
      </div>
      {/* 主题模式 */}
      <div className="flex w-full items-center justify-between">
        <div className="mr-6 space-y-1">
          <div className="text-medium font-medium">主题</div>
          <div className="text-sm text-zinc-500">选择浅色或深色主题</div>
        </div>

        <Controller
          control={control}
          name="themeMode"
          render={({ field }) => (
            <Tabs
              aria-label="主题切换"
              classNames={{
                cursor: "rounded-medium",
              }}
              selectedKey={field.value}
              onSelectionChange={key => field.onChange(key)}
            >
              <Tab
                key="system"
                title={
                  <div className="flex items-center space-x-2">
                    <RiComputerLine size={18} />
                    <span>跟随系统</span>
                  </div>
                }
              />
              <Tab
                key="light"
                title={
                  <div className="flex items-center space-x-2">
                    <RiSunLine size={18} />
                    <span>浅色</span>
                  </div>
                }
              />
              <Tab
                key="dark"
                title={
                  <div className="flex items-center space-x-2">
                    <RiMoonLine size={18} />
                    <span>深色</span>
                  </div>
                }
              />
            </Tabs>
          )}
        />
      </div>
      {/* color 自定义 */}
      <div className="w-full">
        <ColorSettings control={control} />
      </div>
      {/* 字体选择：headless Web 版由浏览器/系统决定字体，隐藏 */}
      {/* <div className="flex w-full items-center justify-between">
        <div className="mr-6 space-y-1">
          <div className="text-medium font-medium">字体</div>
          <div className="text-sm text-zinc-500">选择界面显示的字体</div>
        </div>
        <div className="w-[180px]">
          <Controller
            control={control}
            name="fontFamily"
            render={({ field }) => <FontSelect value={field.value} onChange={field.onChange} />}
          />
        </div>
      </div> */}

      {/* 页面切换动画 FIXME:暂时移除，该功能会导致页面切换时重复渲染，数据请求double */}
      {/* <div className="flex w-full items-center justify-between">
        <div className="mr-6 space-y-1">
          <div className="text-medium font-medium">页面切换动画</div>
          <div className="text-sm text-zinc-500">选择页面切换时的过渡效果</div>
        </div>
        <div className="w-[180px]">
          <Controller
            control={control}
            name="pageTransition"
            render={({ field }) => (
              <Select
                aria-label="页面切换动画"
                selectedKeys={field.value ? new Set([field.value]) : new Set()}
                onSelectionChange={keys => {
                  const value = Array.from(keys)[0] as PageTransition;
                  field.onChange(value);
                }}
              >
                <SelectItem key="none">无动画</SelectItem>
                <SelectItem key="fade">淡入淡出</SelectItem>
                <SelectItem key="slide">滑动</SelectItem>
                <SelectItem key="scale">缩放</SelectItem>
                <SelectItem key="slideUp">上浮</SelectItem>
              </Select>
            )}
          />
        </div>
      </div> */}
      {/* 全局圆角设置 */}
      <div className="flex w-full items-center justify-between">
        <div className="mr-6 space-y-1">
          <div className="text-medium font-medium">圆角</div>
          <div className="text-sm text-zinc-500">调整界面控件的圆角大小</div>
        </div>
        <div className="w-[360px]">
          <Controller
            control={control}
            name="borderRadius"
            render={({ field }) => (
              <Slider
                showTooltip={false}
                size="sm"
                endContent={<span>{field.value}px</span>}
                aria-label="全局圆角"
                value={field.value}
                onChange={v => field.onChange(Number(v))}
                minValue={0}
                maxValue={24}
                step={1}
                classNames={{
                  thumb: "after:hidden",
                }}
              />
            )}
          />
        </div>
      </div>
      <Divider />
      <h2>播放</h2>
      {/* 音质选择 */}
      <div className="flex w-full items-center justify-between">
        <div className="mr-6 space-y-1">
          <div className="text-medium font-medium">音质偏好</div>
          <div className="text-sm text-zinc-500">
            {audioQuality === "auto" && "自动选择最高音质"}
            {audioQuality === "lossless" && "FLAC / Hi-Res"}
            {audioQuality === "high" && "180-320 kbps"}
            {audioQuality === "medium" && "100-140 kbps"}
            {audioQuality === "low" && "60-80 kbps"}
          </div>
        </div>
        <div className="w-[180px]">
          <Controller
            control={control}
            name="audioQuality"
            render={({ field }) => (
              <Select
                disallowEmptySelection
                aria-label="音质偏好"
                selectedKeys={field.value ? new Set([field.value]) : new Set()}
                onSelectionChange={keys => {
                  const value = Array.from(keys)[0] as AudioQuality;
                  field.onChange(value);
                }}
              >
                <SelectItem key="auto">自动</SelectItem>
                <SelectItem key="lossless">无损</SelectItem>
                <SelectItem key="high">高品质</SelectItem>
                <SelectItem key="medium">中等</SelectItem>
                <SelectItem key="low">低品质</SelectItem>
              </Select>
            )}
          />
        </div>
      </div>
      {/* 播放记录上报 */}
      <div className="flex w-full items-center justify-between">
        <div className="mr-6 space-y-1">
          <div className="text-medium font-medium">上报本机播放记录</div>
          <div className="text-sm text-zinc-500">将播放进度同步到Bilibili服务器</div>
        </div>
        <Controller
          control={control}
          name="reportPlayHistory"
          render={({ field }) => <Switch disableAnimation isSelected={field.value} onValueChange={field.onChange} />}
        />
      </div>

      <Divider />
      <h2>下载</h2>
      <div className="flex w-full items-center justify-between">
        <div className="mr-6 space-y-1">
          <div className="text-medium font-medium">下载目录</div>
          <div className="text-sm text-zinc-500">
            填写飞牛存储中的绝对路径（如 /vol1/1000/music/Biu音乐），并确认该目录已在「应用设置 → 授权目录设置」中授权给本应用；留空则使用应用共享目录
          </div>
        </div>
        <div className="w-[360px]">
          <Controller
            control={control}
            name="downloadPath"
            render={({ field }) => (
              <Input
                placeholder="/vol1/1000/music/Biu音乐"
                value={field.value}
                onValueChange={field.onChange}
              />
            )}
          />
        </div>
      </div>

      {/* FFmpeg 路径配置：优先系统/内置，仅在需覆盖时填写绝对路径；保存时服务端实测验证 */}
      <div className="w-full space-y-3">
        <div className="flex w-full items-center justify-between">
          <div className="mr-6 space-y-1">
            <div className="text-medium font-medium">FFmpeg 路径</div>
            <div className="text-sm text-zinc-500">
              通常留空即可（优先系统 ffmpeg，其次应用内置）；仅在需覆盖时填写绝对路径，保存时会实测验证
            </div>
          </div>
          <div className="w-[360px]">
            <Controller
              control={control}
              name="ffmpegPath"
              render={({ field }) => (
                <Input placeholder="留空自动选择（系统 ffmpeg → 内置）" value={field.value} onValueChange={field.onChange} />
              )}
            />
          </div>
        </div>
        <FfmpegStatus />
      </div>
      <Divider />
      <h2>搜索</h2>
      {/* 显示搜索历史 */}
      <div className="flex w-full items-center justify-between">
        <div className="mr-6 space-y-1">
          <div className="text-medium font-medium">显示搜索历史</div>
          <div className="text-sm text-zinc-500">在搜索框中显示搜索历史记录</div>
        </div>
        <Controller
          control={control}
          name="showSearchHistory"
          render={({ field }) => <Switch disableAnimation isSelected={field.value} onValueChange={field.onChange} />}
        />
      </div>

      {/* 系统段：headless Web 版无窗口/托盘/开机自启概念，相关项已隐藏 */}

      <Divider />
      <h2>关于应用</h2>
      <div className="flex w-full items-center justify-between">
        <div className="mr-6 flex items-center space-x-1">
          <span>当前版本 {appVersion}</span>
          <span className="text-sm text-zinc-500">（应用升级由飞牛应用中心管理）</span>
        </div>
        {/* 桌面自动更新按钮：headless 版由应用中心升级，隐藏 */}
        {/* <UpdateCheckButton /> */}
      </div>
      <ImportExport />
    </Form>
  );
};
