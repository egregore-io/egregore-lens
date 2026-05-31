import type { ProviderGroup } from "@/lib/types";
import { SelectRow } from "../controls";
import { splitProviderId } from "./utils";

export function ProviderModelRows({
  disabled,
  value,
  providerGroups,
  onChange,
}: {
  disabled?: boolean;
  value: string;
  providerGroups: ProviderGroup[];
  onChange: (value: string) => void;
}) {
  const [providerName, modelId] = splitProviderId(value);
  const selectedGroup = providerGroups.find((group) => group.provider === providerName);

  return (
    <>
      <SelectRow
        label="Provider"
        value={providerName}
        options={[
          { value: "", label: "Unset" },
          ...providerGroups.map((group) => ({
            value: group.provider,
            label: group.available ? group.provider : `${group.provider} (no key)`,
            disabled: !group.available,
          })),
        ]}
        disabled={disabled}
        onChange={(nextProvider) => {
          const group = providerGroups.find((item) => item.provider === nextProvider);
          onChange(group?.models[0]?.id ?? (nextProvider ? `${nextProvider}:` : ""));
        }}
      />
      <SelectRow
        label="Model"
        hint={
          selectedGroup
            ? `Models from ${selectedGroup.provider}`
            : "Pick a provider first."
        }
        value={selectedGroup && modelId ? `${providerName}:${modelId}` : ""}
        disabled={disabled || !selectedGroup}
        options={[
          { value: "", label: "None" },
          ...(selectedGroup?.models.map((model) => ({
            value: model.id,
            label: model.label,
          })) ?? []),
        ]}
        onChange={onChange}
      />
    </>
  );
}
