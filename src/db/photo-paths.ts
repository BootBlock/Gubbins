/** The stored path of every photo that the database names, in each table that has photos. */
export const PHOTO_PATHS_SQL = `SELECT full_res_opfs_path AS path FROM item_images
     UNION SELECT full_res_opfs_path FROM location_photos;`;
