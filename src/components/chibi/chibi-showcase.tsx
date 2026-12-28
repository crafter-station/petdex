"use client";

import Link from "next/link";
import { useState } from "react";

import { PetSprite } from "@/components/pets/pet-sprite";
import { PetStateViewer } from "@/components/pets/pet-state-viewer";

export type ChibiShowcasePet = {
  id: string;
  displayName: string;
  description: string;
  spritesheetSrc: string;
  chibiOfLabel: string | null;
  chibiOfHref: string | null;
  pairingNote: string | null;
  fromMuelleLabel: string;
  fromMuelleHref: string;
};

type ChibiShowcaseProps = {
  pets: ChibiShowcasePet[];
  selectAria: string;
};

export function ChibiShowcase({ pets, selectAria }: ChibiShowcaseProps) {
  const [selectedId, setSelectedId] = useState(pets[0]?.id ?? "crab");
  const selected = pets.find((pet) => pet.id === selectedId) ?? pets[0];

  if (!selected) return null;

  return (
    <div className="grid gap-10">
      <section aria-label={selectAria}>
        <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-7">
          {pets.map((pet) => {
            const isSelected = pet.id === selected.id;
            return (
              <li
                key={pet.id}
                className={`flex flex-col items-center rounded-2xl border p-3 text-center backdrop-blur transition ${
                  isSelected
                    ? "border-brand/40 bg-brand/10"
                    : "border-border-base bg-surface/60 hover:bg-surface-muted"
                }`}
              >
                <button
                  type="button"
                  onClick={() => setSelectedId(pet.id)}
                  aria-pressed={isSelected}
                  className="flex w-full flex-col items-center"
                >
                  <PetSprite
                    src={pet.spritesheetSrc}
                    state="idle"
                    scale={0.55}
                    label={pet.displayName}
                  />
                  <span className="mt-2 text-sm font-semibold text-foreground">
                    {pet.displayName}
                  </span>
                </button>
                <Link
                  href={pet.fromMuelleHref}
                  className="mt-1 text-[11px] font-medium text-muted-2 underline-offset-2 hover:text-brand hover:underline"
                  rel="noreferrer"
                  target="_blank"
                >
                  {pet.fromMuelleLabel}
                </Link>
                {pet.chibiOfHref && pet.chibiOfLabel ? (
                  <Link
                    href={pet.chibiOfHref}
                    className="mt-0.5 text-[11px] font-medium text-brand underline-offset-2 hover:underline"
                  >
                    {pet.chibiOfLabel}
                  </Link>
                ) : null}
              </li>
            );
          })}
        </ul>
      </section>

      <section className="grid gap-4">
        <div>
          <h2 className="text-2xl font-semibold text-foreground">
            {selected.displayName}
          </h2>
          <p className="mt-2 max-w-2xl text-sm leading-6 text-muted-2">
            {selected.description}
          </p>
          <p className="mt-2 text-sm">
            <Link
              href={selected.fromMuelleHref}
              className="font-medium text-brand underline-offset-2 hover:underline"
              rel="noreferrer"
              target="_blank"
            >
              {selected.fromMuelleLabel}
            </Link>
          </p>
          {selected.pairingNote && selected.chibiOfHref ? (
            <p className="mt-2 text-sm text-foreground">
              {selected.pairingNote}{" "}
              {selected.chibiOfLabel ? (
                <Link
                  href={selected.chibiOfHref}
                  className="font-medium text-brand underline-offset-2 hover:underline"
                >
                  {selected.chibiOfLabel}
                </Link>
              ) : null}
            </p>
          ) : null}
        </div>
        <PetStateViewer
          src={selected.spritesheetSrc}
          petName={selected.displayName}
        />
      </section>
    </div>
  );
}
