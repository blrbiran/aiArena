export interface TeamPalette {
  readonly id: "vermilion" | "teal";
  readonly name: string;
  readonly main: string;
  readonly dark: string;
  readonly soft: string;
}

const VERMILION: TeamPalette = {
  id: "vermilion",
  name: "Vermilion",
  main: "#d9462f",
  dark: "#982918",
  soft: "#f8dcd3",
};

const TEAL: TeamPalette = {
  id: "teal",
  name: "Teal",
  main: "#0f8b8d",
  dark: "#075f61",
  soft: "#d6efed",
};

export function teamForSlot(slot: number): TeamPalette {
  return slot % 2 === 0 ? VERMILION : TEAL;
}
