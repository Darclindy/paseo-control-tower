import type { ReactNode } from "react";
import { Text, View, Pressable } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";

export type Colors = PluginTheme["colors"];

export function SectionCard({
  icon,
  title,
  count,
  action,
  colors,
  children,
}: {
  icon: string;
  title: string;
  count?: number;
  action?: ReactNode;
  colors: Colors;
  children: ReactNode;
}) {
  return (
    <View
      style={{
        backgroundColor: colors.surface1,
        borderColor: colors.border,
        borderWidth: 1,
        borderRadius: 12,
        padding: 16,
        gap: 12,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexWrap: "wrap",
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <View
            style={{
              width: 28,
              height: 28,
              borderRadius: 8,
              backgroundColor: colors.surface2,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Icon name={icon} size={15} color={colors.foreground} />
          </View>
          <Text
            style={{
              color: colors.foreground,
              fontSize: 15,
              fontWeight: "700",
            }}
          >
            {title}
          </Text>
          {count !== undefined && (
            <View
              style={{
                backgroundColor: colors.surface2,
                borderColor: colors.border,
                borderWidth: 1,
                borderRadius: 999,
                paddingHorizontal: 8,
                paddingVertical: 2,
              }}
            >
              <Text
                style={{
                  color: colors.foregroundMuted,
                  fontSize: 12,
                  fontWeight: "600",
                }}
              >
                {count}
              </Text>
            </View>
          )}
        </View>
        {action}
      </View>
      <View style={{ gap: 10 }}>{children}</View>
    </View>
  );
}

export function ItemCard({
  colors,
  accentColor,
  style,
  children,
}: {
  colors: Colors;
  accentColor?: string;
  style?: object;
  children: ReactNode;
}) {
  return (
    <View
      style={{
        backgroundColor: colors.surface2,
        borderColor: colors.border,
        borderWidth: 1,
        borderLeftWidth: accentColor ? 3 : 1,
        borderLeftColor: accentColor ?? colors.border,
        borderRadius: 10,
        padding: 12,
        gap: 8,
        ...style,
      }}
    >
      {children}
    </View>
  );
}

export function Pill({
  label,
  color,
  backgroundColor,
  borderColor,
  icon,
}: {
  label: string;
  color: string;
  backgroundColor: string;
  borderColor?: string;
  icon?: string;
}) {
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        backgroundColor,
        borderColor: borderColor ?? "transparent",
        borderWidth: borderColor ? 1 : 0,
        borderRadius: 999,
        paddingHorizontal: 8,
        paddingVertical: 3,
      }}
    >
      {icon && <Icon name={icon} size={12} color={color} />}
      <Text style={{ color, fontSize: 12, fontWeight: "600" }}>{label}</Text>
    </View>
  );
}

export function ActionButton({
  label,
  icon,
  onPress,
  colors,
  variant = "secondary",
  disabled = false,
  compact = false,
}: {
  label: string;
  icon?: string;
  onPress: () => void;
  colors: Colors;
  variant?: "primary" | "secondary" | "ghost" | "danger";
  disabled?: boolean;
  compact?: boolean;
}) {
  const bg =
    variant === "primary"
      ? colors.accent
      : variant === "secondary"
        ? colors.surface2
        : "transparent";
  const fg =
    variant === "primary"
      ? colors.accentForeground
      : variant === "danger"
        ? colors.statusDanger
        : colors.foreground;
  const borderColor =
    variant === "secondary"
      ? colors.border
      : variant === "danger"
        ? colors.border
        : "transparent";
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        backgroundColor: bg,
        borderColor,
        borderWidth: variant === "secondary" || variant === "danger" ? 1 : 0,
        borderRadius: 8,
        paddingHorizontal: compact ? 10 : 12,
        paddingVertical: compact ? 5 : 7,
        opacity: disabled ? 0.45 : pressed ? 0.8 : 1,
      })}
    >
      {icon && <Icon name={icon} size={13} color={fg} />}
      <Text style={{ color: fg, fontSize: compact ? 12 : 13, fontWeight: "600" }}>
        {label}
      </Text>
    </Pressable>
  );
}

export function MetricTile({
  label,
  value,
  sub,
  ratio,
  barColor,
  colors,
}: {
  label: string;
  value: string;
  sub?: string;
  ratio: number;
  barColor: string;
  colors: Colors;
}) {
  const pct = Math.max(0, Math.min(100, Math.round(ratio * 100)));
  return (
    <View
      style={{
        flex: 1,
        minWidth: 140,
        backgroundColor: colors.surface2,
        borderColor: colors.border,
        borderWidth: 1,
        borderRadius: 10,
        padding: 12,
        gap: 6,
      }}
    >
      <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
        {label}
      </Text>
      <View
        style={{
          flexDirection: "row",
          alignItems: "baseline",
          justifyContent: "space-between",
          gap: 6,
        }}
      >
        <Text
          style={{
            color: colors.foreground,
            fontSize: 16,
            fontWeight: "700",
          }}
        >
          {value}
        </Text>
        {sub && (
          <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>
            {sub}
          </Text>
        )}
      </View>
      <View
        style={{
          height: 5,
          borderRadius: 999,
          backgroundColor: colors.surface0,
          overflow: "hidden",
        }}
      >
        <View
          style={{
            width: `${pct}%`,
            height: "100%",
            borderRadius: 999,
            backgroundColor: barColor,
          }}
        />
      </View>
    </View>
  );
}

export function EmptyBox({
  text,
  hint,
  colors,
}: {
  text: string;
  hint?: string;
  colors: Colors;
}) {
  return (
    <View
      style={{
        backgroundColor: colors.surface0,
        borderColor: colors.border,
        borderWidth: 1,
        borderRadius: 10,
        padding: 14,
        gap: 4,
      }}
    >
      <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>
        {text}
      </Text>
      {hint && (
        <Text style={{ color: colors.foregroundMuted, fontSize: 12, opacity: 0.85 }}>
          {hint}
        </Text>
      )}
    </View>
  );
}

export function FormField({
  label,
  placeholder,
  value,
  onChangeText,
  colors,
  multiline = false,
}: {
  label: string;
  placeholder?: string;
  value: string;
  onChangeText: (v: string) => void;
  colors: Colors;
  multiline?: boolean;
}) {
  return (
    <View style={{ gap: 6 }}>
      <Text
        style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}
      >
        {label}
      </Text>
      <TextInput
        accessibilityLabel={label}
        placeholder={placeholder}
        placeholderTextColor={colors.foregroundMuted}
        multiline={multiline}
        value={value}
        onChangeText={onChangeText}
        style={{
          color: colors.foreground,
          backgroundColor: colors.surface2,
          borderColor: colors.border,
          borderWidth: 1,
          borderRadius: 8,
          paddingHorizontal: 10,
          paddingVertical: 8,
          minHeight: multiline ? 84 : 38,
          fontSize: 13,
          textAlignVertical: multiline ? "top" : "center",
        }}
      />
    </View>
  );
}
