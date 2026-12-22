import { useCallback } from "react";
import { FlatList } from "react-native";
import type { ListRenderItem } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { LicenceRow } from "./licences-model";
import type { LicencesListProps } from "./licences-list.types";

const keyOf = (row: LicenceRow) => row.key;

export function LicencesList({ rows, renderRow }: LicencesListProps) {
  const renderItem = useCallback<ListRenderItem<LicenceRow>>(
    ({ item }) => renderRow(item),
    [renderRow],
  );
  return (
    <FlatList
      data={rows}
      keyExtractor={keyOf}
      initialNumToRender={20}
      contentContainerStyle={styles.list}
      renderItem={renderItem}
      testID="licences-list"
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  list: {
    paddingHorizontal: theme.spacing[4],
    paddingBottom: theme.spacing[8],
  },
}));
