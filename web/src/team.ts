export interface TeamPalette {
  readonly name: string;
  readonly main: string;
  readonly dark: string;
  readonly soft: string;
}

const VERMILION: TeamPalette = {
  name: "Vermilion",
  main: "#d9462f",
  dark: "#982918",
  soft: "#f8dcd3",
};

const TEAL: TeamPalette = {
  name: "Teal",
  main: "#0f8b8d",
  dark: "#075f61",
  soft: "#d6efed",
};

export function teamForSlot(slot: number): TeamPalette {
  return slot % 2 === 0 ? VERMILION : TEAL;
}
