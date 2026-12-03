"use client";

import { useState } from "react";
import { Button } from "@/components/ui";
import { saveProfileAction, deleteProfileAction } from "@/app/actions/enquiries";
import { parseJson } from "@/lib/json";

export interface SavedProfile {
  id: string;
  name: string;
  family: string;
  valuesJson: string;
  customerId: string | null;
  customer?: { name: string } | null;
}


interface ProfilesSectionProps {
  profiles: SavedProfile[];
  customers: Array<{ id: string; name: string }>;
}

export function ProfilesSection({ profiles, customers }: ProfilesSectionProps) {
  const [editingProfile, setEditingProfile] = useState<SavedProfile | null>(null);

  return (
    <div className="space-y-2">
      {profiles.length ? (
        <ul className="divide-y divide-line">
          {profiles.map((profile) => {
            const values = parseJson<Record<string, unknown>>(profile.valuesJson, {});
            return (
              <li key={profile.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5">
                <div>
                  <p className="text-xs font-medium text-ink">{profile.name}</p>
                  <p className="text-[10px] text-muted">
                    {profile.customerId ? `Customer: ${profile.customer?.name ?? profile.customerId}` : "Organization-wide"} · {profile.family}
                    {Object.keys(values).length > 0 ? ` · {Object.keys(values).length} field{Object.keys(values).length !== 1 ? "s" : ""}` : ""}
                  </p>
                  <ul className="mt-1 space-y-0.5 text-[10px] text-muted">
                    {Object.entries(values).map(([key, value]) => (
                      <li key={key} className="flex">
                        <span className="font-medium mr-1">{key}:</span>
                        <span>{typeof value === "number" ? String(value) : (value as string) ?? "—"}</span>
                      </li>
                    ))}
                  </ul>
                </div>
                <div className="flex gap-1">
                  <Button size="sm" variant="ghost" onClick={() => setEditingProfile(profile)}>Edit</Button>
                  <form action={deleteProfileAction}>
                    <input type="hidden" name="profileId" value={profile.id} />
                    <Button size="sm" variant="ghost">Delete</Button>
                  </form>
                </div>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="px-4 py-3 text-xs text-muted">No saved profiles yet. Create one to prefill common specifications.</p>
      )}
      <div className="border-t border-line">
        <details className="group">
          <summary className="cursor-pointer list-none px-4 py-2.5 text-xs font-medium text-accent hover:underline">
            {editingProfile ? "Edit profile" : "Add a profile"}
          </summary>
          <form
            action={saveProfileAction}
            className="grid gap-3 border-t border-line px-4 py-4 sm:grid-cols-4"
          >
            <input type="hidden" name="profileId" value={editingProfile?.id ?? ""} />
            <label className="block text-xs text-soft">
              Profile name
              <input name="name" required defaultValue={editingProfile?.name ?? ""} className="mt-1" />
            </label>
            <label className="block text-xs text-soft">
              Fastener family
              <select name="family" required className="mt-1">
                <option value="bolt">Bolt</option>
                <option value="nut">Nut</option>
                <option value="washer">Washer</option>
                <option value="threadedRod">Threaded rod</option>
                <option value="screw">Screw</option>
                <option value="stud">Stud</option>
                <option value="other">Other / mixed</option>
              </select>
            </label>
            <label className="block text-xs text-soft">
              Customer scope (optional)
              <select name="customerId" className="mt-1">
                <option value="">Organization-wide</option>
                {customers.map((customer) => (
                  <option key={customer.id} value={customer.id} defaultChecked={editingProfile?.customerId === customer.id}>
                    {customer.name}
                  </option>
                ))}
              </select>
            </label>
            <div className="sm:col-span-4"><Button size="sm" variant="primary">{editingProfile?.id ? "Save changes" : "Create profile"}</Button></div>
          </form>
        </details>
      </div>
    </div>
  );
}
