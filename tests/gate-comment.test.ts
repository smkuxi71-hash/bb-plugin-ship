import {it,expect} from "vitest";
import {gateComment} from "../lib/gate-comment";
it("extracts only the same gate's quoted draft",()=>{
 const text="\u0060gate-a1\u0060\n**Готовый текст указания:**\n\n> первая\n> вторая\n\nзаметка";
 expect(gateComment(text,"gate-a1")).toBe("первая\nвторая");
 expect(gateComment(text,"gate-a")).toBeUndefined();
 expect(gateComment(text+" gate-b","gate-a1")).toBeUndefined();
 expect(gateComment("gate-a1\n> цитата","gate-a1")).toBeUndefined();
 expect(gateComment(text.replace("первая","x".repeat(4001)),"gate-a1")).toBeUndefined();
});
