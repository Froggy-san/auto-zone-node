class APIFeatures {
  public queryString;
  public query;
  public filtersObj;
  constructor(query: any, queryString: any) {
    this.query = query;
    this.queryString = queryString;

    // 1. Shallow copy the query and strip out administrative terms
    const queryObj = { ...queryString };
    const excludedFields = ["page", "sort", "limit", "fields"];
    excludedFields.forEach((el) => delete queryObj[el]);

    // 2. Map non-prefixed operators onto Mongo's: ?price[gte]=100 arrives as
    //    { price: { gte: "100" } } and has to become { price: { $gte: 100 } }.
    //
    //    THE OLD PATTERN NEVER MATCHED ANYTHING. `(?<!\b)\b` asks for a
    //    position that is simultaneously not a word boundary and a word
    //    boundary, so it is unsatisfiable - the comment claiming it meant
    //    "not preceded by a $" described `(?<!\$)`, which is not what was
    //    written. Every documented operator query therefore reached Mongo
    //    unprefixed, and `{ price: { gte: "100" } }` is not an error there: it
    //    is read as an equality match against that literal sub-document, so
    //    `?price[gte]=100` silently returned nothing instead of failing.
    //
    //    THE MATCH IS ON JSON KEYS ONLY - the trailing `":` - and that is why
    //    it is done this way rather than by repairing the lookbehind. Matching
    //    the bare words rewrites them inside VALUES too, so a search for
    //    `made in japan` becomes `made $in japan` and `brake or clutch`
    //    becomes `brake $or clutch`. `in`, `or` and `options` are ordinary
    //    English words; they are operators only in key position.
    //
    //    An already-prefixed key cannot be hit twice: in `"$gte":` the
    //    character after the quote is `$`, not `g`, so the pattern does not
    //    match it, which is why no lookbehind is needed at all.
    //
    //    Values stay strings here on purpose - Mongoose casts them against the
    //    schema path when the query runs, which is what turns "100" into a
    //    number, a hex string into an ObjectId, and an `exists` of "false"
    //    into the boolean false. Coercing them here would mean guessing the
    //    type of a path this class cannot see.
    let queryStr = JSON.stringify(queryObj);
    queryStr = queryStr.replace(
      /"(gte|gt|lte|lt|ne|nin|in|or|and|exists|regex|options)":/g,
      (_match, op) => `"$${op}":`,
    );
    this.filtersObj = JSON.parse(queryStr);
  }
  filter() {
    this.query = this.query.find(this.filtersObj);
    return this;
  }

  sort() {
    const sort = this.queryString.sort;
    if (sort && typeof sort === "string") {
      const sortBy = sort.split(",").join(" ");
      this.query = this.query.sort(sortBy);
    } else {
      this.query = this.query.sort("-createdAt");
    }
    return this;
  }

  limitFields() {
    const fields = this.queryString.fields;
    if (fields && typeof fields === "string") {
      const fieldsStr = fields.split(",").join(" ");
      this.query = this.query.select(fieldsStr);
    } else {
      this.query = this.query.select("-__v");
    }
    return this;
  }

  paginate() {
    const page = this.queryString.page
      ? parseInt(this.queryString.page as string)
      : 1;
    const limit = this.queryString.limit
      ? parseInt(this.queryString.limit as string)
      : 100;
    const skip = (page - 1) * limit;
    this.query = this.query.skip(skip).limit(limit);
    return this;
  }
}
export default APIFeatures;

// !important - Before 'qs' library:  This file is the main utility for processing API query parameters  for filtering, sorting, field limiting, and pagination. It defines the APIFeatures class which takes a Mongoose query and the request query string, processes the filters, and applies them to the query. The class methods allow chaining for easy use in controllers. The helper function processReqQuery is used to convert the query string into a MongoDB filter object while excluding certain fields from regex processing.

// import { processReqQuery } from "./helper";
// const EXCLUDED_REX_FIELDS = [
//   "category",
//   "productType",
//   "productBrand",
//   "carMaker",
//   "carModel",
//   "_id",
//   "plateNumber",
//   "motorNumber",
//   "chassisNumber",
//   "odometer",
// ];

// class APIFeatures {
//   public queryString;
//   public query;
//   public filtersObj;
//   constructor(query: any, queryString: any) {
//     this.query = query;
//     this.queryString = queryString;

//     //! the fieldsToPreventRegex are the fields you want the function to avoid putting the regex filter on like the (_id,category,ext).
//     this.filtersObj = processReqQuery({
//       query: queryString,
//       excludedFields: ["page", "sort", "limit", "fields"],
//       fieldsToPreventRegex: EXCLUDED_REX_FIELDS,
//     });

//     // const queryObj = { ...queryString };

//     // const excludedFields = ["page", "sort", "limit", "fields"];
//     // excludedFields.forEach((el) => delete queryObj[el]);

//     // // 2. Advanced Filtering (gte, gt, etc.)
//     // let queryStr = JSON.stringify(queryObj);
//     // queryStr = queryStr.replace(/\b(gte|gt|lte|lt)\b/g, (match) => `$${match}`);

//     // this.filtersObj = JSON.parse(queryStr);
//     // // 3. IMPROVEMENT: Make string filters case-insensitive (Regex)
//     // // This allows searching 'bosch' to find 'Bosch'
//     // Object.keys(this.filtersObj).forEach((key) => {
//     //   const value = this.filtersObj[key];

//     //   // 1. Define keys that should NEVER use regex (your MongoDB IDs)
//     //   const exactMatchKeys = [
//     //     "category",
//     //     "productType",
//     //     "productBrand",
//     //     "carMaker",
//     //     "carModel",
//     //     "_id",
//     //   ];

//     //   if (
//     //     typeof value === "string" &&
//     //     !exactMatchKeys.includes(key) && // Skip IDs
//     //     value !== "true" &&
//     //     value !== "false"
//     //   ) {
//     //     this.filtersObj[key] = { $regex: value, $options: "i" };
//     //   }
//     // });
//   }
//   filter() {
//     this.query = this.query.find(this.filtersObj);
//     return this;
//   }

//   sort() {
//     const sort = this.queryString.sort;
//     if (sort && typeof sort === "string") {
//       const sortBy = sort.split(",").join(" ");
//       this.query = this.query.sort(sortBy);
//     } else {
//       this.query = this.query.sort("-createdAt");
//     }
//     return this;
//   }

//   limitFields() {
//     const fields = this.queryString.fields;
//     if (fields && typeof fields === "string") {
//       const fieldsStr = fields.split(",").join(" ");
//       this.query = this.query.select(fieldsStr);
//     } else {
//       this.query = this.query.select("-__v");
//     }
//     return this;
//   }

//   paginate() {
//     const page = this.queryString.page
//       ? parseInt(this.queryString.page as string)
//       : 1;
//     const limit = this.queryString.limit
//       ? parseInt(this.queryString.limit as string)
//       : 100;
//     const skip = (page - 1) * limit;
//     this.query = this.query.skip(skip).limit(limit);
//     return this;
//   }
// }
// export default APIFeatures;
