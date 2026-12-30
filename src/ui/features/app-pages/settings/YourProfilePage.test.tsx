// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  registerOperatorProfileProvider,
  type OperatorProfilePatch,
  type OperatorProfileProvider,
  type OperatorProfileRecord,
  type OperatorProfileSnapshot,
} from "@/stores/extensions/operatorProfile";
import {
  registerProfileSection,
  unregisterProfileSection,
} from "./profileSectionRegistry";
import { YourProfilePage } from "./YourProfilePage";

afterEach(() => {
  cleanup();
  unregisterProfileSection("test.accounts");
});

function createFakeProfileProvider(initial?: Partial<OperatorProfileSnapshot>) {
  let state: OperatorProfileSnapshot = {
    status: "ready",
    connected: true,
    profile: {
      id: "h_owner01",
      internalName: "host-owner",
      displayName: "Studio Owner",
      name: "Studio Owner",
      avatar: { kind: "identicon", seed: "seed-initial" },
      email: "",
      revision: 1,
      source: "http://127.0.0.1:4100",
    },
    fallbackName: "host-owner",
    devicesStatus: "ready",
    passkeys: [
      {
        deviceId: "dev_pk1",
        label: "Phone",
        deviceKind: "phone",
        createdAt: Date.now() - 86_400_000,
        lastSeenAt: Date.now() - 3_600_000,
      },
      {
        deviceId: "dev_pk2",
        label: "Laptop",
        deviceKind: "desktop",
        createdAt: Date.now() - 172_800_000,
        lastSeenAt: Date.now() - 7_200_000,
      },
    ],
    devices: [
      {
        deviceId: "dev_pk1",
        label: "Phone",
        role: "owner",
        deviceKind: "phone",
        createdAt: Date.now() - 86_400_000,
        approvedAt: Date.now() - 86_400_000,
        lastSeenAt: Date.now() - 3_600_000,
      },
      {
        deviceId: "dev_pk2",
        label: "Laptop",
        role: "owner",
        deviceKind: "desktop",
        createdAt: Date.now() - 172_800_000,
        approvedAt: Date.now() - 172_800_000,
        lastSeenAt: Date.now() - 7_200_000,
      },
      {
        deviceId: "dev_3",
        label: "Studio workstation",
        role: "device",
        deviceKind: "desktop",
        createdAt: Date.now() - 400_000_000,
        approvedAt: Date.now() - 400_000_000,
        lastSeenAt: Date.now() - 300_000_000,
      },
      {
        deviceId: "dev_4",
        label: "Spare phone",
        role: "device",
        deviceKind: "phone",
        createdAt: Date.now() - 900_000_000,
        approvedAt: Date.now() - 900_000_000,
        lastSeenAt: Date.now() - 800_000_000,
      },
    ],
    error: null,
    devicesError: null,
    ...initial,
  };
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const listener of listeners) listener();
  };

  const refresh = vi.fn(async () => undefined);
  const openMachinesAndDevices = vi.fn();
  const updateProfile = vi.fn(async (patch: OperatorProfilePatch): Promise<OperatorProfileRecord> => {
    const cur = state.profile!;
    const nextDisplayName =
      "displayName" in patch ? (patch.displayName?.trim() || null) : cur.displayName;
    const nextEmail =
      "email" in patch ? (patch.email?.trim() || "") : cur.email;
    const nextAvatar = "avatar" in patch ? (patch.avatar ?? null) : cur.avatar;
    const updated: OperatorProfileRecord = {
      ...cur,
      displayName: nextDisplayName,
      name: nextDisplayName ?? cur.internalName,
      email: nextEmail,
      avatar: nextAvatar,
      revision: cur.revision + 1,
    };
    state = { ...state, profile: updated };
    emit();
    return updated;
  });
  const revokeDevice = vi.fn(async (deviceId: string) => {
    state = {
      ...state,
      devices: state.devices.filter((d) => d.deviceId !== deviceId),
      passkeys: state.passkeys.filter((p) => p.deviceId !== deviceId),
    };
    emit();
  });
  const revokePasskey = vi.fn(async (deviceId?: string) => {
    state = {
      ...state,
      passkeys: deviceId ? state.passkeys.filter((p) => p.deviceId !== deviceId) : [],
      devices: deviceId ? state.devices.filter((d) => d.deviceId !== deviceId) : state.devices.filter((d) => d.role !== "owner"),
    };
    emit();
  });

  const provider: OperatorProfileProvider = {
    getSnapshot: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refresh,
    updateProfile,
    revokeDevice,
    revokePasskey,
    openMachinesAndDevices,
  };

  return {
    provider,
    refresh,
    updateProfile,
    revokeDevice,
    revokePasskey,
    openMachinesAndDevices,
    setState(patch: Partial<OperatorProfileSnapshot>) {
      state = { ...state, ...patch };
      emit();
    },
  };
}

describe("YourProfilePage", () => {
  it("edits display name and drawn picture on legacy fallback while disabling email with an explanation", async () => {
    const fake = createFakeProfileProvider();
    const unregister = registerOperatorProfileProvider(fake.provider);
    try {
      render(<YourProfilePage />);
      const nameInput = screen.getByLabelText("Your name") as HTMLInputElement;
      expect(nameInput.value).toBe("Studio Owner");

      // Typing updates "Where others see it" preview immediately before blur
      fireEvent.change(nameInput, { target: { value: "Lead Designer" } });
      expect(screen.getAllByText("Lead Designer").length).toBe(2);
      expect(screen.queryByText(/on a linked computer/i)).toBeNull();
      expect(screen.queryByText(/next Nexus/i)).toBeNull();

      fireEvent.blur(nameInput);
      await waitFor(() =>
        expect(fake.updateProfile).toHaveBeenCalledWith(
          { displayName: "Lead Designer" },
          { source: "http://127.0.0.1:4100", ownerId: "h_owner01" },
        ),
      );

      // Email editing is disabled with explanation when private owner profiles are unsupported
      const emailInput = screen.getByLabelText("Your email") as HTMLInputElement;
      expect(emailInput.disabled).toBe(true);
      expect(
        screen.getByText(/requires a local Nexus connection that supports private owner profiles/i),
      ).toBeTruthy();

      // Draw another persists a fresh identicon seed
      fireEvent.click(screen.getByRole("button", { name: "Draw another" }));
      await waitFor(() =>
        expect(fake.updateProfile).toHaveBeenCalledWith(
          expect.objectContaining({
            avatar: expect.objectContaining({ kind: "identicon" }),
          }),
          { source: "http://127.0.0.1:4100", ownerId: "h_owner01" },
        ),
      );

      // Window lock, password, and email-sharing controls are intentionally absent
      expect(screen.queryByText(/Lock Lens on this computer/i)).toBeNull();
      expect(screen.queryByText(/Set a password/i)).toBeNull();
      expect(screen.queryByText(/Show my email to people/i)).toBeNull();
    } finally {
      unregister();
    }
  });

  it("caps signed-in devices at 3 with Show all, revokes devices on confirmation, and shows real passkey state", async () => {
    const fake = createFakeProfileProvider();
    const unregister = registerOperatorProfileProvider(fake.provider);
    try {
      render(<YourProfilePage />);
      expect(screen.getByText(/2\. Phone and Laptop sign in with them\./)).toBeTruthy();
      expect(screen.getByText("This computer")).toBeTruthy();
      expect(screen.queryByText("Studio workstation")).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: /Show all 5 devices/ }));
      expect(screen.getByText("Studio workstation")).toBeTruthy();
      expect(screen.getByText("Spare phone")).toBeTruthy();

      // Sign out requires confirmation then revokes device
      const signOutButtons = screen.getAllByRole("button", { name: "Sign out" });
      fireEvent.click(signOutButtons[0]!);
      fireEvent.click(screen.getByRole("button", { name: "Confirm sign out" }));
      await waitFor(() => expect(fake.revokeDevice).toHaveBeenCalledWith("dev_pk1"));

      // Machines and Devices link opens the devices page
      fireEvent.click(screen.getByRole("button", { name: /Machines and Devices/ }));
      expect(fake.openMachinesAndDevices).toHaveBeenCalledTimes(1);
    } finally {
      unregister();
    }
  });

  it("shows 'None yet.' when no passkeys exist, lowercases mid-sentence 'Your', and renders plugin sections only while registered", () => {
    const fake = createFakeProfileProvider({
      passkeys: [
        {
          deviceId: "dev_y1",
          label: "Your phone",
          deviceKind: "phone",
          createdAt: Date.now() - 86_400_000,
          lastSeenAt: Date.now() - 3_600_000,
        },
        {
          deviceId: "dev_y2",
          label: "Your laptop",
          deviceKind: "desktop",
          createdAt: Date.now() - 172_800_000,
          lastSeenAt: Date.now() - 7_200_000,
        },
      ],
      devices: [],
    });
    const unregister = registerOperatorProfileProvider(fake.provider);
    try {
      const { rerender } = render(<YourProfilePage />);
      expect(screen.getByText("2. Your phone and your laptop sign in with them.")).toBeTruthy();

      fake.setState({ passkeys: [] });
      rerender(<YourProfilePage />);
      expect(screen.getByText("None yet.")).toBeTruthy();
      expect(screen.queryByTestId("fake-accounts-section")).toBeNull();

      registerProfileSection({
        id: "test.accounts",
        owner: "plugin:test",
        order: 10,
        Render: () => <section data-testid="fake-accounts-section">Plugin accounts</section>,
      });
      rerender(<YourProfilePage />);
      expect(screen.getByTestId("fake-accounts-section")).toBeTruthy();

      unregisterProfileSection("test.accounts");
      rerender(<YourProfilePage />);
      expect(screen.queryByTestId("fake-accounts-section")).toBeNull();
    } finally {
      unregister();
    }
  });

  it("preserves newer edits and compensating reverts while an earlier name save is in flight", async () => {
    let releaseFirst!: (rec: OperatorProfileRecord) => void;
    const firstPromise = new Promise<OperatorProfileRecord>((resolve) => {
      releaseFirst = resolve;
    });
    const fake = createFakeProfileProvider();
    let callNum = 0;
    fake.updateProfile.mockImplementation(async (patch: OperatorProfilePatch) => {
      callNum += 1;
      if (callNum === 1) {
        return firstPromise;
      }
      const prev = fake.provider.getSnapshot().profile!;
      const next: OperatorProfileRecord = {
        ...prev,
        displayName: "displayName" in patch ? (patch.displayName ?? null) : prev.displayName,
        name:
          "displayName" in patch
            ? (patch.displayName ?? prev.internalName)
            : prev.name,
        revision: prev.revision + 1,
      };
      fake.setState({ profile: next });
      return next;
    });
    const unregister = registerOperatorProfileProvider(fake.provider);
    try {
      render(<YourProfilePage />);
      const nameInput = screen.getByLabelText("Your name") as HTMLInputElement;

      // Blur "First", then revert back to original "Studio Owner" while "First" is still in flight.
      fireEvent.change(nameInput, { target: { value: "First" } });
      fireEvent.blur(nameInput);
      await waitFor(() => expect(fake.updateProfile).toHaveBeenCalledTimes(1));

      fireEvent.change(nameInput, { target: { value: "Studio Owner" } });
      fireEvent.blur(nameInput);

      const firstSaved: OperatorProfileRecord = {
        ...fake.provider.getSnapshot().profile!,
        displayName: "First",
        name: "First",
        revision: 2,
      };
      fake.setState({ profile: firstSaved });
      releaseFirst(firstSaved);

      await waitFor(() => expect(fake.updateProfile).toHaveBeenCalledTimes(2));
      expect(fake.updateProfile).toHaveBeenLastCalledWith(
        { displayName: "Studio Owner" },
        { source: "http://127.0.0.1:4100", ownerId: "h_owner01" },
      );
      await waitFor(() => expect(nameInput.value).toBe("Studio Owner"));
    } finally {
      unregister();
    }
  });

  it("resets dirty drafts across disconnect and reconnect so edits from A never write to B", async () => {
    const fake = createFakeProfileProvider({
      profile: {
        id: "h_owner01",
        internalName: "host-owner",
        displayName: null,
        name: "Studio Owner",
        avatar: { kind: "identicon", seed: "seed-initial" },
        email: "",
        ownerProfileSupported: true,
        shareEmailWithPeers: false,
        revision: 1,
        source: "http://127.0.0.1:4100",
      },
    });
    const unregister = registerOperatorProfileProvider(fake.provider);
    try {
      render(<YourProfilePage />);
      const emailInput = screen.getByLabelText("Your email") as HTMLInputElement;

      // Dirty email on Gateway A, then disconnect (profile becomes null) before blur.
      fireEvent.change(emailInput, { target: { value: "dirty-a@example.com" } });
      expect(emailInput.value).toBe("dirty-a@example.com");

      fake.setState({ connected: false, profile: null, status: "unavailable" });
      await waitFor(() => expect(emailInput.value).toBe(""));

      // Connect to Gateway B (even with the same h_ id) -> blurring must never write A's draft to B.
      fake.setState({
        connected: true,
        status: "ready",
        profile: {
          id: "h_owner01",
          internalName: "host-owner-b",
          displayName: null,
          name: "Gateway B Owner",
          avatar: null,
          email: "b@example.com",
          ownerProfileSupported: true,
          shareEmailWithPeers: false,
          revision: 1,
          source: "http://127.0.0.1:4200",
        },
      });
      await waitFor(() => expect(emailInput.value).toBe("b@example.com"));
      fireEvent.blur(emailInput);
      await new Promise((r) => setTimeout(r, 20));
      expect(fake.updateProfile).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
  });

  it("shows a plain load error with Try again and hides raw backend text when profile loading fails", async () => {
    const fake = createFakeProfileProvider({
      status: "unavailable",
      profile: null,
      error: 'nexus gateway 404 on /api/v1/identities/resolve: {"detail":"missing"}',
    });
    const unregister = registerOperatorProfileProvider(fake.provider);
    try {
      render(<YourProfilePage />);
      expect(screen.getByText("Your profile can't be read right now.")).toBeTruthy();
      expect(screen.queryByText(/gateway/i)).toBeNull();
      expect(screen.queryByText(/identities\/resolve/i)).toBeNull();
      expect(screen.queryByText(/404/)).toBeNull();

      fake.refresh.mockClear();
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      expect(fake.refresh).toHaveBeenCalledTimes(1);
    } finally {
      unregister();
    }
  });

  it("keeps cached profile values visible alongside the retry banner when a background refresh fails", () => {
    const fake = createFakeProfileProvider({
      status: "ready",
      error: "Your profile can't be read right now.",
    });
    const unregister = registerOperatorProfileProvider(fake.provider);
    try {
      render(<YourProfilePage />);
      expect((screen.getByLabelText("Your name") as HTMLInputElement).value).toBe("Studio Owner");
      expect(screen.getByText("Your profile can't be read right now.")).toBeTruthy();

      fake.refresh.mockClear();
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      expect(fake.refresh).toHaveBeenCalledTimes(1);
    } finally {
      unregister();
    }
  });

  it("shows a plain devices error without Gateway text and hides None yet for passkeys when devices fail", () => {
    const fake = createFakeProfileProvider({
      devicesStatus: "unavailable",
      passkeys: [],
      devices: [],
      devicesError: "Gateway link scope changed before dispatch",
    });
    const unregister = registerOperatorProfileProvider(fake.provider);
    try {
      render(<YourProfilePage />);
      expect(screen.getAllByText("Your devices can't be read right now.").length).toBeGreaterThanOrEqual(2);
      expect(screen.queryByText("None yet.")).toBeNull();
      expect(screen.queryByText(/gateway/i)).toBeNull();
      expect(screen.queryByText(/dispatch/i)).toBeNull();
    } finally {
      unregister();
    }
  });

  it("replaces backend save failures with a plain message, redacts name and email in logs, and keeps local validation messages", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fake = createFakeProfileProvider({
      profile: {
        id: "h_owner01",
        internalName: "host-owner",
        displayName: null,
        name: "Q",
        avatar: { kind: "identicon", seed: "seed-initial" },
        email: "",
        ownerProfileSupported: true,
        shareEmailWithPeers: false,
        revision: 1,
        source: "http://127.0.0.1:4100",
      },
    });
    fake.updateProfile.mockRejectedValue(
      new Error(
        "nexus gateway 500 on http://127.0.0.1:4100/api/v1/agents/h_owner01/metadata for Q privateprefix'owner@example.com privateprefix?owner@example.com privateprefix{owner@example.com privateprefix.host-owner@example.com {\"name\":\"Q\",\"email\":\"privateprefix'owner@example.com\"}",
      ),
    );
    const unregister = registerOperatorProfileProvider(fake.provider);
    try {
      const { container } = render(<YourProfilePage />);
      const nameInput = screen.getByLabelText("Your name") as HTMLInputElement;
      const emailInput = screen.getByLabelText("Your email") as HTMLInputElement;

      // Local check: name too long keeps its own sentence without hitting the backend.
      fireEvent.change(nameInput, { target: { value: "A".repeat(41) } });
      fireEvent.blur(nameInput);
      expect(screen.getByText("Name must be 40 characters or fewer.")).toBeTruthy();
      expect(fake.updateProfile).not.toHaveBeenCalled();

      // Local check: invalid email keeps its own sentence without hitting the backend.
      fireEvent.change(emailInput, { target: { value: "not-an-email" } });
      fireEvent.blur(emailInput);
      expect(screen.getByText("Enter a valid email address.")).toBeTruthy();
      expect(fake.updateProfile).not.toHaveBeenCalled();

      // Local check: unsupported or too-large picture keeps its own sentence.
      const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
      const badFile = new File(["plain text"], "doc.txt", { type: "text/plain" });
      fireEvent.change(fileInput, { target: { files: [badFile] } });
      await waitFor(() =>
        expect(screen.getByText("Choose a PNG, JPEG, or WebP picture.")).toBeTruthy(),
      );

      // Backend save failure shows the plain message only and logs only allowlisted diagnostics (zero raw PII).
      fireEvent.change(emailInput, { target: { value: "privateprefix?owner@example.com" } });
      fireEvent.blur(emailInput);
      await waitFor(() =>
        expect(screen.getByText("That could not be saved. Try again.")).toBeTruthy(),
      );
      expect(screen.queryByText(/gateway/i)).toBeNull();
      expect(screen.queryByText(/127\.0\.0\.1/i)).toBeNull();
      expect(screen.queryByText(/api\/v1/i)).toBeNull();
      expect(warnSpy).toHaveBeenCalled();
      const logged = warnSpy.mock.calls.map((args) => args.join(" ")).join("\n");
      expect(logged).toContain("status=500");
      expect(logged).toContain("path=/api/v1/agents/[id]/metadata");
      expect(logged).not.toContain("privateprefix");
      expect(logged).not.toContain("owner@example.com");
      expect(logged).not.toContain("h_owner01");
      expect(logged).not.toMatch(/(?<![A-Za-z0-9])Q(?![A-Za-z0-9])/);
      expect(logged).not.toContain('"name"');
    } finally {
      warnSpy.mockRestore();
      unregister();
    }
  });

  it("supports durable owner rename, linked-computer preview, and share-email switch when owner profile is available", async () => {
    const fake = createFakeProfileProvider({
      profile: {
        id: "h_owner01",
        internalName: "Studio Owner",
        displayName: null,
        name: "Studio Owner",
        avatar: { kind: "identicon", seed: "seed-initial" },
        email: "owner@example.com",
        shareEmailWithPeers: false,
        ownerProfileSupported: true,
        ownerProfileUpdatedAtMs: 100,
        revision: 1,
        source: "http://127.0.0.1:4100",
      },
    });
    fake.updateProfile.mockImplementation(async (patch: OperatorProfilePatch) => {
      const cur = fake.provider.getSnapshot().profile!;
      const nextName = "name" in patch && patch.name ? patch.name : cur.name;
      const updated: OperatorProfileRecord = {
        ...cur,
        internalName: nextName,
        displayName: null,
        name: nextName,
        email: "email" in patch ? (patch.email ?? "") : cur.email,
        shareEmailWithPeers:
          "shareEmailWithPeers" in patch
            ? Boolean(patch.shareEmailWithPeers)
            : cur.shareEmailWithPeers,
        ownerProfileUpdatedAtMs: (cur.ownerProfileUpdatedAtMs ?? 100) + 1,
      };
      fake.setState({ profile: updated });
      return updated;
    });
    const unregister = registerOperatorProfileProvider(fake.provider);
    try {
      render(<YourProfilePage />);

      // Linked-computer preview row replaces the local-only disclaimer.
      expect(screen.getByText(/on a linked computer/i)).toBeTruthy();
      expect(screen.queryByText(/Shown across Lens on this computer\./i)).toBeNull();

      // Blank name is rejected locally without sending an invalid rename to Nexus.
      const nameInput = screen.getByLabelText("Your name") as HTMLInputElement;
      fireEvent.change(nameInput, { target: { value: "   " } });
      fireEvent.blur(nameInput);
      expect(screen.getByText("Enter your name.")).toBeTruthy();
      expect(fake.updateProfile).not.toHaveBeenCalled();

      // Non-empty name sends durable `name` update and reflects across all 3 preview lines.
      fireEvent.change(nameInput, { target: { value: "Primary Operator" } });
      expect(screen.getAllByText("Primary Operator").length).toBe(3);
      fireEvent.blur(nameInput);
      await waitFor(() =>
        expect(fake.updateProfile).toHaveBeenCalledWith(
          { name: "Primary Operator" },
          { source: "http://127.0.0.1:4100", ownerId: "h_owner01" },
        ),
      );

      // Email saves via private owner profile when supported.
      const emailInput = screen.getByLabelText("Your email") as HTMLInputElement;
      expect(emailInput.disabled).toBe(false);
      fireEvent.change(emailInput, { target: { value: "updated@example.com" } });
      fireEvent.blur(emailInput);
      await waitFor(() =>
        expect(fake.updateProfile).toHaveBeenCalledWith(
          { email: "updated@example.com" },
          { source: "http://127.0.0.1:4100", ownerId: "h_owner01" },
        ),
      );

      // Share email switch persists shareEmailWithPeers via Nexus owner profile.
      const shareSwitch = screen.getByRole("switch", {
        name: "Show my email to people I am linked with",
      });
      expect(shareSwitch.getAttribute("aria-checked")).toBe("false");
      fireEvent.click(shareSwitch);
      await waitFor(() =>
        expect(fake.updateProfile).toHaveBeenCalledWith(
          { shareEmailWithPeers: true },
          { source: "http://127.0.0.1:4100", ownerId: "h_owner01" },
        ),
      );
      await waitFor(() => expect(shareSwitch.getAttribute("aria-checked")).toBe("true"));
    } finally {
      unregister();
    }
  });

  it("cancels delayed image decode on unmount and gateway switch so A's picture never writes to B", async () => {
    const fake = createFakeProfileProvider();
    const unregister = registerOperatorProfileProvider(fake.provider);
    try {
      const { container, unmount } = render(<YourProfilePage />);
      const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;

      let resolveBytes!: (buf: ArrayBuffer) => void;
      const slowFile = new File([new Uint8Array([137, 80, 78, 71])], "slow.png", {
        type: "image/png",
      });
      Object.defineProperty(slowFile, "arrayBuffer", {
        value: () =>
          new Promise<ArrayBuffer>((resolve) => {
            resolveBytes = resolve;
          }),
      });

      fireEvent.change(fileInput, { target: { files: [slowFile] } });
      await waitFor(() => expect(typeof resolveBytes).toBe("function"));

      // Unmount while decode is in flight, then switch provider to Gateway B before decode finishes.
      unmount();
      fake.setState({
        connected: true,
        status: "ready",
        profile: {
          id: "h_owner02",
          internalName: "host-owner-b",
          displayName: null,
          name: "Gateway B Owner",
          avatar: null,
          email: "",
          ownerProfileSupported: true,
          shareEmailWithPeers: false,
          revision: 1,
          source: "http://127.0.0.1:4200",
        },
      });

      resolveBytes(new Uint8Array([137, 80, 78, 71]).buffer);
      await new Promise((r) => setTimeout(r, 30));
      expect(fake.updateProfile).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
  });

  it("keeps committed share-email state and shows a safe cleanup warning when legacy metadata scrub conflicts", async () => {
    const fake = createFakeProfileProvider({
      profile: {
        id: "h_owner01",
        internalName: "host-owner",
        displayName: null,
        name: "Studio Owner",
        avatar: { kind: "identicon", seed: "seed-initial" },
        email: "owner@example.com",
        ownerProfileSupported: true,
        shareEmailWithPeers: false,
        revision: 1,
        source: "http://127.0.0.1:4100",
      },
    });
    fake.updateProfile.mockImplementation(async (patch) => {
      const current = fake.provider.getSnapshot().profile!;
      const next = {
        ...current,
        ...("displayName" in patch ? { displayName: patch.displayName ?? null } : {}),
        ...("avatar" in patch ? { avatar: patch.avatar ?? null } : {}),
        ...("email" in patch ? { email: patch.email ?? "" } : {}),
        ...("shareEmailWithPeers" in patch
          ? { shareEmailWithPeers: patch.shareEmailWithPeers }
          : {}),
        legacyMetadataCleanupFailed: true,
      };
      fake.setState({ profile: next });
      return next;
    });
    const unregister = registerOperatorProfileProvider(fake.provider);
    try {
      render(<YourProfilePage />);
      const shareSwitch = screen.getByRole("switch", {
        name: "Show my email to people I am linked with",
      });
      expect(shareSwitch.getAttribute("aria-checked")).toBe("false");

      fireEvent.click(shareSwitch);
      await waitFor(() => expect(shareSwitch.getAttribute("aria-checked")).toBe("true"));
      expect(
        screen.getByText(
          "Your change was saved, but an older copy in shared agent metadata could not be cleared. Try saving again.",
        ),
      ).toBeTruthy();
      expect(screen.queryByText("That could not be saved. Try again.")).toBeNull();
    } finally {
      unregister();
    }
  });

  it("renders the profile read-only without bogus devices errors when canEdit is false", () => {
    const fake = createFakeProfileProvider({
      connected: true,
      canEdit: false,
      devicesStatus: "unavailable",
      devices: [],
      passkeys: [],
      devicesError: null,
    });
    const unregister = registerOperatorProfileProvider(fake.provider);
    try {
      render(<YourProfilePage />);
      expect(screen.getByText("This profile is read-only right now.")).toBeTruthy();
      expect((screen.getByLabelText("Your name") as HTMLInputElement).disabled).toBe(true);
      expect((screen.getByLabelText("Your email") as HTMLInputElement).disabled).toBe(true);
      expect((screen.getByRole("button", { name: "Choose a picture" }) as HTMLButtonElement).disabled).toBe(true);
      expect((screen.getByRole("button", { name: "Draw another" }) as HTMLButtonElement).disabled).toBe(true);
      expect(screen.queryByText("Your devices can't be read right now.")).toBeNull();
      expect(fake.updateProfile).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
  });
});
