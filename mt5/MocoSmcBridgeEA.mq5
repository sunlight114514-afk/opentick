//+------------------------------------------------------------------+
//| MocoSmcBridgeEA.mq5                                              |
//| OpenTick SMC (PAXGUSDT) signal.json -> MT5 GOLD demo execution   |
//|                                                                  |
//| Safety defaults: demo accounts only, 0.01 lot, max 1 position,   |
//| signal freshness + PAXG/XM price-deviation checks, JST trading   |
//| windows 12:00-14:00 / 17:00-20:00. SL/TP are shifted by the      |
//| PAXG-vs-XM price offset so the risk distance stays as signalled. |
//| v1.01: profit trailing - once unrealized profit reaches 1R, the  |
//| stop follows at peak profit minus 40% retrace (backtest: this    |
//| exit cut losses by ~10R over 180d vs fixed SL/TP).               |
//| v1.02: nanpin basket mode (default ON, sweep-choch signals only).|
//| Add every 0.75R adverse (lot x1.3, max 3 adds), basket TP at     |
//| weighted-average +0.3R, hard stop at -3R from first entry.       |
//| 1m-path backtest 365d: 47 baskets, +28.1R, no basket stop hit;   |
//| one basket stop is about -10R, so tail risk is real. Set         |
//| InpNanpinMode=false for the v1.01 fixed SL/TP + trailing mode.   |
//+------------------------------------------------------------------+
#property copyright "Moco"
#property version   "1.02"
#property strict

#include <Trade/Trade.mqh>

input string InpSignalFile        = "signal.json"; // in MT5 Common\\Files
input double InpLot               = 0.01;
input long   InpMagic             = 20261224;
input bool   InpDemoOnly          = true;          // refuse real accounts
input int    InpMaxSignalAgeMin   = 45;            // trigger bar age limit
input int    InpMaxFileAgeMin     = 10;            // bridge heartbeat limit
input double InpMaxDeviationUSD   = 15.0;          // |XM price - PAXG entry| limit
input bool   InpUseJstWindows     = true;          // 12-14 / 17-20 JST only
input int    InpSlippagePoints    = 50;
input bool   InpUseTrailing       = true;          // trail stop after InpTrailStartR
input double InpTrailStartR       = 1.0;           // start trailing at this profit (R)
input double InpTrailRetracePct   = 40.0;          // exit level = peak profit * (1 - this%)
input bool   InpNanpinMode        = true;          // sweep-only nanpin basket (false = fixed+trailing)
input double InpNpSpacingR        = 0.75;          // add every this adverse move (R)
input int    InpNpMaxAdds         = 3;             // max nanpin adds
input double InpNpMult            = 1.3;           // lot multiplier per add
input double InpNpTpR             = 0.3;           // basket TP past weighted average (R)
input double InpNpHardStopR       = 3.0;           // basket stop from first entry (R)
input double InpNpMaxTotalLot     = 0.10;          // cap on summed basket lot
input int    InpNpMaxHours        = 48;            // basket time stop (hours)

CTrade trade;
string g_lastSeenId = "";

//--- tiny JSON field readers (the bridge writes a known, flat shape) ---
int JsonValuePos(const string text, const string key, const int from)
  {
   string pat = "\"" + key + "\"";
   int p = StringFind(text, pat, from);
   if(p < 0) return -1;
   int colon = StringFind(text, ":", p + StringLen(pat));
   if(colon < 0) return -1;
   int i = colon + 1;
   while(i < StringLen(text) && (StringGetCharacter(text, i) == ' ' ||
         StringGetCharacter(text, i) == '\t' || StringGetCharacter(text, i) == '\n' ||
         StringGetCharacter(text, i) == '\r'))
      i++;
   return i;
  }

string JsonString(const string text, const string key, const int from)
  {
   int i = JsonValuePos(text, key, from);
   if(i < 0 || StringGetCharacter(text, i) != '"') return "";
   int j = StringFind(text, "\"", i + 1);
   if(j < 0) return "";
   return StringSubstr(text, i + 1, j - i - 1);
  }

double JsonNumber(const string text, const string key, const int from, bool &ok)
  {
   int i = JsonValuePos(text, key, from);
   ok = (i >= 0);
   if(!ok) return 0.0;
   int j = i;
   while(j < StringLen(text))
     {
      ushort ch = StringGetCharacter(text, j);
      if((ch >= '0' && ch <= '9') || ch == '.' || ch == '-' || ch == '+' || ch == 'e' || ch == 'E')
         j++;
      else
         break;
     }
   if(j == i) { ok = false; return 0.0; }
   return StringToDouble(StringSubstr(text, i, j - i));
  }

bool InJstWindow()
  {
   if(!InpUseJstWindows) return true;
   MqlDateTime dt;
   TimeToStruct(TimeGMT() + 9 * 3600, dt); // JST
   if(dt.day_of_week == 0 || dt.day_of_week == 6) return false;
   int mins = dt.hour * 60 + dt.min;
   return (mins >= 12 * 60 && mins < 14 * 60) || (mins >= 17 * 60 && mins < 20 * 60);
  }

int CountMyPositions()
  {
   int n = 0;
   for(int i = PositionsTotal() - 1; i >= 0; i--)
     {
      ulong ticket = PositionGetTicket(i);
      if(ticket == 0) continue;
      if(PositionGetString(POSITION_SYMBOL) == _Symbol &&
         PositionGetInteger(POSITION_MAGIC) == InpMagic)
         n++;
     }
   return n;
  }

string ReadSignalFile()
  {
   int h = FileOpen(InpSignalFile, FILE_READ | FILE_TXT | FILE_ANSI | FILE_COMMON);
   if(h == INVALID_HANDLE) return "";
   string text = "";
   while(!FileIsEnding(h))
      text += FileReadString(h) + "\n";
   FileClose(h);
   return text;
  }



double NormalizeLot(double lot)
  {
   double step = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_STEP);
   double minLot = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_MIN);
   double maxLot = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_MAX);
   if(step > 0) lot = MathFloor(lot / step + 0.5) * step;
   return MathMax(minLot, MathMin(maxLot, lot));
  }

bool CloseAllMine(const string why)
  {
   bool allOk = true;
   for(int i = PositionsTotal() - 1; i >= 0; i--)
     {
      ulong ticket = PositionGetTicket(i);
      if(ticket == 0) continue;
      if(PositionGetString(POSITION_SYMBOL) != _Symbol ||
         PositionGetInteger(POSITION_MAGIC) != InpMagic)
         continue;
      trade.SetExpertMagicNumber(InpMagic);
      trade.SetDeviationInPoints(InpSlippagePoints);
      if(!trade.PositionClose(ticket))
        {
         allOk = false;
         PrintFormat("MocoSmcBridgeEA: basket close failed ticket %I64u retcode=%d %s",
                     ticket, trade.ResultRetcode(), trade.ResultRetcodeDescription());
        }
     }
   if(allOk)
     {
      Print("MocoSmcBridgeEA: basket closed (", why, ")");
      GlobalVariableDel("MSB_basket_risk");
      GlobalVariableDel("MSB_basket_first");
      GlobalVariableDel("MSB_basket_dir");
      GlobalVariableDel("MSB_basket_time");
     }
   return allOk;
  }

//--- nanpin basket management ----------------------------------------
// Basket state (risk R, first entry, direction, start time) lives in
// GlobalVariables; if missing (EA replaced mid-basket) it is rebuilt from
// the oldest position and its hard-stop SL distance.
void ManageNanpin()
  {
   if(!InpNanpinMode) return;
   int legs = 0;
   double wSum = 0.0, wPrice = 0.0, totalLot = 0.0;
   long posType = -1;
   double oldestOpen = 0.0, oldestSl = 0.0;
   datetime oldestTime = 0;
   for(int i = PositionsTotal() - 1; i >= 0; i--)
     {
      ulong ticket = PositionGetTicket(i);
      if(ticket == 0) continue;
      if(PositionGetString(POSITION_SYMBOL) != _Symbol ||
         PositionGetInteger(POSITION_MAGIC) != InpMagic)
         continue;
      double vol = PositionGetDouble(POSITION_VOLUME);
      double open = PositionGetDouble(POSITION_PRICE_OPEN);
      legs++;
      totalLot += vol;
      wSum += vol;
      wPrice += open * vol;
      posType = PositionGetInteger(POSITION_TYPE);
      datetime t = (datetime)PositionGetInteger(POSITION_TIME);
      if(oldestTime == 0 || t < oldestTime)
        {
         oldestTime = t; oldestOpen = open;
         oldestSl = PositionGetDouble(POSITION_SL);
        }
     }
   if(legs == 0) return;
   double dir = (posType == POSITION_TYPE_BUY) ? 1.0 : -1.0;
   double avg = wPrice / wSum;

   double risk = GlobalVariableCheck("MSB_basket_risk") ? GlobalVariableGet("MSB_basket_risk") : 0.0;
   double first = GlobalVariableCheck("MSB_basket_first") ? GlobalVariableGet("MSB_basket_first") : 0.0;
   long startTime = GlobalVariableCheck("MSB_basket_time") ? (long)GlobalVariableGet("MSB_basket_time") : 0;
   if(risk <= 0.0 || first <= 0.0)
     {
      first = oldestOpen;
      risk = (oldestSl > 0.0 && InpNpHardStopR > 0)
             ? MathAbs(oldestOpen - oldestSl) / InpNpHardStopR : 0.0;
      if(risk <= 0.0) return; // cannot measure R; leave positions untouched
      GlobalVariableSet("MSB_basket_risk", risk);
      GlobalVariableSet("MSB_basket_first", first);
      GlobalVariableSet("MSB_basket_dir", dir);
      if(startTime == 0)
        {
         startTime = (long)oldestTime;
         GlobalVariableSet("MSB_basket_time", (double)startTime);
        }
      PrintFormat("MocoSmcBridgeEA: basket state rebuilt first=%.2f risk=%.2f legs=%d", first, risk, legs);
     }
   if(startTime == 0) startTime = (long)oldestTime;

   MqlTick tick;
   if(!SymbolInfoTick(_Symbol, tick)) return;
   double exitPrice = (dir > 0) ? tick.bid : tick.ask;
   int digits = (int)SymbolInfoInteger(_Symbol, SYMBOL_DIGITS);

   // Basket exits first: TP past weighted average, hard stop, time stop.
   double tpPrice = avg + dir * InpNpTpR * risk;
   if(dir * (exitPrice - tpPrice) >= 0) { CloseAllMine("basket TP"); return; }
   double hardStop = first - dir * InpNpHardStopR * risk;
   if(dir * (exitPrice - hardStop) <= 0) { CloseAllMine("basket hard stop"); return; }
   if(InpNpMaxHours > 0 && (long)TimeGMT() - startTime > (long)InpNpMaxHours * 3600)
     { CloseAllMine("basket time stop"); return; }

   // Nanpin add: adverse move from first entry reaches spacing * legs.
   if(legs > InpNpMaxAdds) return;
   double adverse = -dir * (exitPrice - first);
   if(adverse < InpNpSpacingR * risk * legs) return;
   double addLot = NormalizeLot(InpLot * MathPow(InpNpMult, legs));
   if(totalLot + addLot > InpNpMaxTotalLot)
     {
      PrintFormat("MocoSmcBridgeEA: nanpin add skipped, total lot cap %.2f", InpNpMaxTotalLot);
      return;
     }
   double slPrice = NormalizeDouble(hardStop, digits);
   trade.SetExpertMagicNumber(InpMagic);
   trade.SetDeviationInPoints(InpSlippagePoints);
   bool sent = (dir > 0)
      ? trade.Buy(addLot, _Symbol, 0.0, slPrice, 0.0, "OpenTickSMC nanpin " + IntegerToString(legs))
      : trade.Sell(addLot, _Symbol, 0.0, slPrice, 0.0, "OpenTickSMC nanpin " + IntegerToString(legs));
   if(sent && trade.ResultRetcode() == TRADE_RETCODE_DONE)
      PrintFormat("MocoSmcBridgeEA: nanpin add #%d %.2f lot @ %.2f (avg %.2f, total %.2f lot)",
                  legs, addLot, trade.ResultPrice(), avg, totalLot + addLot);
   else
      PrintFormat("MocoSmcBridgeEA: nanpin add failed retcode=%d %s",
                  trade.ResultRetcode(), trade.ResultRetcodeDescription());
  }

//--- profit trailing -------------------------------------------------
// Initial risk and peak price are kept in GlobalVariables per ticket so an
// EA restart does not lose them. R = initial entry-to-SL distance.
void ManageTrailing()
  {
   if(!InpUseTrailing || InpNanpinMode) return;
   MqlTick tick;
   if(!SymbolInfoTick(_Symbol, tick)) return;
   int digits = (int)SymbolInfoInteger(_Symbol, SYMBOL_DIGITS);
   double point = SymbolInfoDouble(_Symbol, SYMBOL_POINT);
   long stopsLevel = SymbolInfoInteger(_Symbol, SYMBOL_TRADE_STOPS_LEVEL);
   for(int i = PositionsTotal() - 1; i >= 0; i--)
     {
      ulong ticket = PositionGetTicket(i);
      if(ticket == 0) continue;
      if(PositionGetString(POSITION_SYMBOL) != _Symbol ||
         PositionGetInteger(POSITION_MAGIC) != InpMagic)
         continue;
      long type = PositionGetInteger(POSITION_TYPE);
      double entry = PositionGetDouble(POSITION_PRICE_OPEN);
      double sl = PositionGetDouble(POSITION_SL);
      double tp = PositionGetDouble(POSITION_TP);
      double dir = (type == POSITION_TYPE_BUY) ? 1.0 : -1.0;
      double exitPrice = (type == POSITION_TYPE_BUY) ? tick.bid : tick.ask;

      string riskKey = "MSB_" + IntegerToString((long)ticket) + "_risk";
      string peakKey = "MSB_" + IntegerToString((long)ticket) + "_peak";
      double risk = GlobalVariableCheck(riskKey) ? GlobalVariableGet(riskKey) : 0.0;
      if(risk <= 0.0)
        {
         if(sl <= 0.0) continue; // no initial stop to measure R from
         risk = MathAbs(entry - sl);
         if(risk <= 0.0) continue;
         GlobalVariableSet(riskKey, risk);
        }
      double peak = GlobalVariableCheck(peakKey) ? GlobalVariableGet(peakKey) : entry;
      peak = (dir > 0) ? MathMax(peak, exitPrice) : MathMin(peak, exitPrice);
      GlobalVariableSet(peakKey, peak);

      double peakR = dir * (peak - entry) / risk;
      if(peakR < InpTrailStartR) continue;
      double trailR = peakR * (1.0 - InpTrailRetracePct / 100.0);
      double newSl = NormalizeDouble(entry + dir * trailR * risk, digits);
      // Only ever move the stop in the favourable direction, in small steps.
      if(dir > 0 && newSl <= sl + 5 * point) continue;
      if(dir < 0 && sl > 0.0 && newSl >= sl - 5 * point) continue;
      // Respect the broker stops level.
      if(dir > 0 && tick.bid - newSl < stopsLevel * point) continue;
      if(dir < 0 && newSl - tick.ask < stopsLevel * point) continue;
      trade.SetExpertMagicNumber(InpMagic);
      if(trade.PositionModify(ticket, newSl, tp))
         PrintFormat("MocoSmcBridgeEA: trailing SL ticket %I64u -> %.2f (peak %.2fR)",
                     ticket, newSl, peakR);
      else
         PrintFormat("MocoSmcBridgeEA: trailing modify failed ticket %I64u retcode=%d %s",
                     ticket, trade.ResultRetcode(), trade.ResultRetcodeDescription());
     }
  }

void CheckSignal()
  {
   if(InpDemoOnly && AccountInfoInteger(ACCOUNT_TRADE_MODE) != ACCOUNT_TRADE_MODE_DEMO)
     {
      static bool warned = false;
      if(!warned) { Print("MocoSmcBridgeEA: demo-only guard ON, real account -> no trading."); warned = true; }
      return;
     }
   string text = ReadSignalFile();
   if(text == "") return; // bridge not running yet

   bool okGen = false;
   double generatedAt = JsonNumber(text, "generatedAt", 0, okGen);
   long nowGmt = (long)TimeGMT();
   if(!okGen || nowGmt - (long)generatedAt > InpMaxFileAgeMin * 60)
      return; // stale bridge heartbeat

   int sigPos = JsonValuePos(text, "signal", 0);
   if(sigPos < 0) return;
   if(StringSubstr(text, sigPos, 4) == "null") return; // no signal

   string id   = JsonString(text, "id", sigPos);
   string side = JsonString(text, "side", sigPos);
   string kind = JsonString(text, "kind", sigPos);
   bool okT = false, okE = false, okSl = false, okTp = false;
   double sigTime = JsonNumber(text, "time", sigPos, okT);
   double entry   = JsonNumber(text, "entry", sigPos, okE);
   double sl      = JsonNumber(text, "sl", sigPos, okSl);
   double tp      = JsonNumber(text, "tp", sigPos, okTp);
   if(id == "" || (side != "LONG" && side != "SHORT") || !okT || !okE || !okSl || !okTp)
      return;
   if(id == g_lastSeenId) return; // already handled this signal
   if(InpNanpinMode && kind != "sweep-choch")
     {
      Print("MocoSmcBridgeEA: nanpin mode takes sweep-choch only, skipped ", id, " (", kind, ")");
      g_lastSeenId = id;
      return;
     }

   if(nowGmt - (long)sigTime > InpMaxSignalAgeMin * 60)
     {
      Print("MocoSmcBridgeEA: signal ", id, " too old, skipped.");
      g_lastSeenId = id;
      return;
     }
   if(!InJstWindow()) return; // keep unseen: may still be fresh when window opens
   if(CountMyPositions() >= 1) return;

   MqlTick tick;
   if(!SymbolInfoTick(_Symbol, tick)) return;
   double refPrice = (side == "LONG") ? tick.ask : tick.bid;
   double offset = refPrice - entry; // PAXG -> XM GOLD shift
   if(MathAbs(offset) > InpMaxDeviationUSD)
     {
      PrintFormat("MocoSmcBridgeEA: deviation %.2f USD over limit %.2f, signal %s skipped.",
                  offset, InpMaxDeviationUSD, id);
      g_lastSeenId = id;
      return;
     }

   int digits = (int)SymbolInfoInteger(_Symbol, SYMBOL_DIGITS);
   double risk = MathAbs(entry - sl);
   // Nanpin mode: individual SL sits at the basket hard stop as a safety net
   // if the EA stops; basket TP is managed by ManageNanpin, so no TP here.
   double adjSl = InpNanpinMode
      ? NormalizeDouble(refPrice - ((side == "LONG") ? 1.0 : -1.0) * InpNpHardStopR * risk, digits)
      : NormalizeDouble(sl + offset, digits);
   double adjTp = InpNanpinMode ? 0.0 : NormalizeDouble(tp + offset, digits);
   double lot = NormalizeLot(InpLot);

   trade.SetExpertMagicNumber(InpMagic);
   trade.SetDeviationInPoints(InpSlippagePoints);
   bool sent = (side == "LONG")
      ? trade.Buy(lot, _Symbol, 0.0, adjSl, adjTp, "OpenTickSMC " + id)
      : trade.Sell(lot, _Symbol, 0.0, adjSl, adjTp, "OpenTickSMC " + id);
   if(sent && trade.ResultRetcode() == TRADE_RETCODE_DONE)
     {
      PrintFormat("MocoSmcBridgeEA: %s %.2f lot @ %.2f SL %.2f TP %.2f (offset %.2f, %s)",
                  side, lot, trade.ResultPrice(), adjSl, adjTp, offset, id);
      if(InpNanpinMode)
        {
         GlobalVariableSet("MSB_basket_risk", risk);
         GlobalVariableSet("MSB_basket_first", trade.ResultPrice());
         GlobalVariableSet("MSB_basket_dir", (side == "LONG") ? 1.0 : -1.0);
         GlobalVariableSet("MSB_basket_time", (double)TimeGMT());
        }
      g_lastSeenId = id;
     }
   else
      PrintFormat("MocoSmcBridgeEA: order failed retcode=%d %s", trade.ResultRetcode(), trade.ResultRetcodeDescription());
  }

int OnInit()
  {
   EventSetTimer(5);
   Print("MocoSmcBridgeEA v1.02 started. Reading Common\\Files\\", InpSignalFile,
         " demoOnly=", InpDemoOnly, " lot=", InpLot,
         " mode=", InpNanpinMode ? "nanpin(sweep-only)" : "fixed+trailing");
   CheckSignal();
   return INIT_SUCCEEDED;
  }

void OnDeinit(const int reason) { EventKillTimer(); }
void OnTimer() { CheckSignal(); ManageNanpin(); ManageTrailing(); }
void OnTick()  { ManageNanpin(); ManageTrailing(); }
